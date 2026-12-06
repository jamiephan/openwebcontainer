// Browser-compatible implementation of Node.js 20 `readline` (and the
// `readline/promises` API, re-exported by readline-promises.js).
// Modeled on lib/internal/readline/{interface,utils,callbacks}.js.

import EventEmitter from './events.js';

const internals = EventEmitter[Symbol.for('owc.events.internals')];
const { AbortError, invalidArgType, makeNodeError } = internals;

const kEscape = '\x1b';
const kUTF16SurrogateThreshold = 0x10000; // 2 ** 16
const kKeypressDecoder = Symbol('keypress-decoder');
const kEscapeDecoder = Symbol('escape-decoder');
const kSawKeyPress = Symbol('_sawKeyPress');
const kQuestionReject = Symbol('kQuestionReject');
const kPreBuffer = Symbol('kPreBuffer');
const kIterator = Symbol('kIterator');
const ESCAPE_CODE_TIMEOUT = 500;
const kMincrlfDelay = 100;
// \r\n, \n, or \r followed by something other than \n
const lineEnding = /\r?\n|\r(?!\n)/g;

function CSI(strings, ...args) {
  let ret = `${kEscape}[`;
  for (let n = 0; n < strings.length; n++) {
    ret += strings[n];
    if (n < args.length) ret += args[n];
  }
  return ret;
}
CSI.kEscape = kEscape;
CSI.kClearToLineBeginning = CSI`1K`;
CSI.kClearToLineEnd = CSI`0K`;
CSI.kClearLine = CSI`2K`;
CSI.kClearScreenDown = CSI`0J`;

function nextTick(fn, ...args) {
  const p = globalThis.process;
  if (p && typeof p.nextTick === 'function') p.nextTick(fn, ...args);
  else queueMicrotask(() => fn(...args));
}

function now() {
  return Date.now();
}

// ---------------------------------------------------------------------------
// String helpers
// ---------------------------------------------------------------------------

function charLengthLeft(str, i) {
  if (i <= 0) return 0;
  if ((i > 1 && str.codePointAt(i - 2) >= kUTF16SurrogateThreshold) ||
      str.codePointAt(i - 1) >= kUTF16SurrogateThreshold) {
    return 2;
  }
  return 1;
}

function charLengthAt(str, i) {
  if (str.length <= i) {
    // Pretend to move to the right. This is necessary to autocomplete while
    // moving to the right.
    return 1;
  }
  return str.codePointAt(i) >= kUTF16SurrogateThreshold ? 2 : 1;
}

// eslint-disable-next-line no-control-regex
const ansi = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;

function stripVTControlCharacters(str) {
  return String(str).replace(ansi, '');
}

function isFullWidthCodePoint(code) {
  return code >= 0x1100 && (
    code <= 0x115f ||
    code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) ||
    (code >= 0x3250 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0xa4c6) ||
    (code >= 0xa960 && code <= 0xa97c) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6b) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1b000 && code <= 0x1b001) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

function isZeroWidthCodePoint(code) {
  return code <= 0x1F ||
    (code >= 0x7F && code <= 0x9F) ||
    (code >= 0x300 && code <= 0x36F) ||
    (code >= 0x200B && code <= 0x200F) ||
    (code >= 0x20D0 && code <= 0x20FF) ||
    (code >= 0xFE00 && code <= 0xFE0F) ||
    (code >= 0xFE20 && code <= 0xFE2F) ||
    (code >= 0xE0100 && code <= 0xE01EF);
}

function getStringWidth(str, removeControlChars = true) {
  let width = 0;
  if (removeControlChars) str = stripVTControlCharacters(str);
  for (const char of str) {
    const code = char.codePointAt(0);
    if (isFullWidthCodePoint(code)) width += 2;
    else if (!isZeroWidthCodePoint(code)) width++;
  }
  return width;
}

function commonPrefix(strings) {
  if (strings.length === 0) return '';
  if (strings.length === 1) return strings[0];
  const sorted = [...strings].sort();
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  for (let i = 0; i < min.length; i++) {
    if (min[i] !== max[i]) return min.slice(0, i);
  }
  return min;
}

// Streaming decoder accepting strings, Uint8Array/Buffer or ArrayBuffer.
class ChunkDecoder {
  constructor() {
    this.decoder = new TextDecoder('utf-8');
  }
  write(chunk) {
    if (chunk == null) return '';
    if (typeof chunk === 'string') return chunk;
    if (chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk);
    if (ArrayBuffer.isView(chunk)) {
      const u8 = chunk instanceof Uint8Array ? chunk
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      return this.decoder.decode(u8, { stream: true });
    }
    return String(chunk);
  }
  end() {
    return this.decoder.decode();
  }
}

// ---------------------------------------------------------------------------
// Keypress parsing (port of lib/internal/readline/utils.js emitKeys)
// ---------------------------------------------------------------------------

/*
  Some patterns seen in terminal key escape codes, derived from combos seen
  at http://www.midnight-commander.org/browser/lib/tty/key.c

  ESC letter
  ESC [ letter
  ESC [ modifier letter
  ESC [ 1 ; modifier letter
  ESC [ num char
  ESC [ num ; modifier char
  ESC O letter
  ESC O modifier letter
  ESC O 1 ; modifier letter
  ESC N letter
  ESC [ [ num ; modifier char
  ESC [ [ 1 ; modifier letter
  ESC ESC [ num char
  ESC ESC O letter

  - char is usually ~ but $ and ^ also happen with rxvt
  - modifier is 1 +
                (shift     * 1) +
                (left_alt  * 2) +
                (ctrl      * 4) +
                (right_alt * 8)
  - two leading ESCs apparently mean the same as one leading ESC
*/
function* emitKeys(stream) {
  while (true) {
    let ch = yield;
    let s = ch;
    let escaped = false;
    const key = {
      sequence: null,
      name: undefined,
      ctrl: false,
      meta: false,
      shift: false,
    };

    if (ch === kEscape) {
      escaped = true;
      s += (ch = yield);

      if (ch === kEscape) {
        s += (ch = yield);
      }
    }

    if (escaped && (ch === 'O' || ch === '[')) {
      // ANSI escape sequence
      let code = ch;
      let modifier = 0;

      if (ch === 'O') {
        // ESC O letter
        // ESC O modifier letter
        s += (ch = yield);

        if (ch >= '0' && ch <= '9') {
          modifier = (ch >> 0) - 1;
          s += (ch = yield);
        }

        code += ch;
      } else if (ch === '[') {
        // ESC [ letter
        // ESC [ modifier letter
        // ESC [ [ modifier letter
        // ESC [ [ num char
        s += (ch = yield);

        if (ch === '[') {
          // \x1b[[A
          //      ^--- escape codes might have a second bracket
          code += ch;
          s += (ch = yield);
        }

        const cmdStart = s.length - 1;

        // Skip one or two leading digits
        if (ch >= '0' && ch <= '9') {
          s += (ch = yield);

          if (ch >= '0' && ch <= '9') {
            s += (ch = yield);

            if (ch >= '0' && ch <= '9') {
              s += (ch = yield);
            }
          }
        }

        // skip modifier
        if (ch === ';') {
          s += (ch = yield);

          if (ch >= '0' && ch <= '9') {
            s += yield;
          }
        }

        /*
         * We buffered enough data, now trying to extract code
         * and modifier from it
         */
        const cmd = s.slice(cmdStart);
        let match;

        if ((match = /^(?:(\d\d?)(?:;(\d))?([~^$])|(\d{3}~))$/.exec(cmd))) {
          if (match[4]) {
            code += match[4];
          } else {
            code += match[1] + match[3];
            modifier = (match[2] || 1) - 1;
          }
        } else if ((match = /^((\d;)?(\d))?([A-Za-z])$/.exec(cmd))) {
          code += match[4];
          modifier = (match[3] || 1) - 1;
        } else {
          code += cmd;
        }
      }

      // Parse the key modifier
      key.ctrl = !!(modifier & 4);
      key.meta = !!(modifier & 10);
      key.shift = !!(modifier & 1);
      key.code = code;

      // Parse the key itself
      switch (code) {
        /* xterm/gnome ESC [ letter (with modifier) */
        case '[P': key.name = 'f1'; break;
        case '[Q': key.name = 'f2'; break;
        case '[R': key.name = 'f3'; break;
        case '[S': key.name = 'f4'; break;

        /* xterm/gnome ESC O letter (without modifier) */
        case 'OP': key.name = 'f1'; break;
        case 'OQ': key.name = 'f2'; break;
        case 'OR': key.name = 'f3'; break;
        case 'OS': key.name = 'f4'; break;

        /* xterm/rxvt ESC [ number ~ */
        case '[11~': key.name = 'f1'; break;
        case '[12~': key.name = 'f2'; break;
        case '[13~': key.name = 'f3'; break;
        case '[14~': key.name = 'f4'; break;

        /* paste bracket mode */
        case '[200~': key.name = 'paste-start'; break;
        case '[201~': key.name = 'paste-end'; break;

        /* from Cygwin and used in libuv */
        case '[[A': key.name = 'f1'; break;
        case '[[B': key.name = 'f2'; break;
        case '[[C': key.name = 'f3'; break;
        case '[[D': key.name = 'f4'; break;
        case '[[E': key.name = 'f5'; break;

        /* common */
        case '[15~': key.name = 'f5'; break;
        case '[17~': key.name = 'f6'; break;
        case '[18~': key.name = 'f7'; break;
        case '[19~': key.name = 'f8'; break;
        case '[20~': key.name = 'f9'; break;
        case '[21~': key.name = 'f10'; break;
        case '[23~': key.name = 'f11'; break;
        case '[24~': key.name = 'f12'; break;

        /* xterm ESC [ letter */
        case '[A': key.name = 'up'; break;
        case '[B': key.name = 'down'; break;
        case '[C': key.name = 'right'; break;
        case '[D': key.name = 'left'; break;
        case '[E': key.name = 'clear'; break;
        case '[F': key.name = 'end'; break;
        case '[H': key.name = 'home'; break;

        /* xterm/gnome ESC O letter */
        case 'OA': key.name = 'up'; break;
        case 'OB': key.name = 'down'; break;
        case 'OC': key.name = 'right'; break;
        case 'OD': key.name = 'left'; break;
        case 'OE': key.name = 'clear'; break;
        case 'OF': key.name = 'end'; break;
        case 'OH': key.name = 'home'; break;

        /* xterm/rxvt ESC [ number ~ */
        case '[1~': key.name = 'home'; break;
        case '[2~': key.name = 'insert'; break;
        case '[3~': key.name = 'delete'; break;
        case '[4~': key.name = 'end'; break;
        case '[5~': key.name = 'pageup'; break;
        case '[6~': key.name = 'pagedown'; break;

        /* putty */
        case '[[5~': key.name = 'pageup'; break;
        case '[[6~': key.name = 'pagedown'; break;

        /* rxvt */
        case '[7~': key.name = 'home'; break;
        case '[8~': key.name = 'end'; break;

        /* rxvt keys with modifiers */
        case '[a': key.name = 'up'; key.shift = true; break;
        case '[b': key.name = 'down'; key.shift = true; break;
        case '[c': key.name = 'right'; key.shift = true; break;
        case '[d': key.name = 'left'; key.shift = true; break;
        case '[e': key.name = 'clear'; key.shift = true; break;

        case '[2$': key.name = 'insert'; key.shift = true; break;
        case '[3$': key.name = 'delete'; key.shift = true; break;
        case '[5$': key.name = 'pageup'; key.shift = true; break;
        case '[6$': key.name = 'pagedown'; key.shift = true; break;
        case '[7$': key.name = 'home'; key.shift = true; break;
        case '[8$': key.name = 'end'; key.shift = true; break;

        case 'Oa': key.name = 'up'; key.ctrl = true; break;
        case 'Ob': key.name = 'down'; key.ctrl = true; break;
        case 'Oc': key.name = 'right'; key.ctrl = true; break;
        case 'Od': key.name = 'left'; key.ctrl = true; break;
        case 'Oe': key.name = 'clear'; key.ctrl = true; break;

        case '[2^': key.name = 'insert'; key.ctrl = true; break;
        case '[3^': key.name = 'delete'; key.ctrl = true; break;
        case '[5^': key.name = 'pageup'; key.ctrl = true; break;
        case '[6^': key.name = 'pagedown'; key.ctrl = true; break;
        case '[7^': key.name = 'home'; key.ctrl = true; break;
        case '[8^': key.name = 'end'; key.ctrl = true; break;

        /* misc. */
        case '[Z': key.name = 'tab'; key.shift = true; break;
        default: key.name = 'undefined'; break;
      }
    } else if (ch === '\r') {
      // carriage return
      key.name = 'return';
      key.meta = escaped;
    } else if (ch === '\n') {
      // Enter, should have been called linefeed
      key.name = 'enter';
      key.meta = escaped;
    } else if (ch === '\t') {
      // tab
      key.name = 'tab';
      key.meta = escaped;
    } else if (ch === '\b' || ch === '\x7f') {
      // backspace or ctrl+h
      key.name = 'backspace';
      key.meta = escaped;
    } else if (ch === kEscape) {
      // escape key
      key.name = 'escape';
      key.meta = escaped;
    } else if (ch === ' ') {
      key.name = 'space';
      key.meta = escaped;
    } else if (!escaped && ch <= '\x1a') {
      // ctrl+letter
      key.name = String.fromCharCode(ch.charCodeAt(0) + 'a'.charCodeAt(0) - 1);
      key.ctrl = true;
    } else if (/^[0-9A-Za-z]$/.test(ch)) {
      // Letter, number, shift+letter
      key.name = ch.toLowerCase();
      key.shift = /^[A-Z]$/.test(ch);
      key.meta = escaped;
    } else if (escaped) {
      // Escape sequence timeout
      key.name = ch.length ? undefined : 'escape';
      key.meta = true;
    }

    key.sequence = s;

    if (s.length !== 0 && (key.name !== undefined || escaped)) {
      /* Named character or sequence */
      stream.emit('keypress', escaped ? undefined : s, key);
    } else if (charLengthAt(s, 0) === s.length) {
      /* Single unnamed character, e.g. "." */
      stream.emit('keypress', s, key);
    }
    /* Unrecognized or broken escape sequence, don't emit anything */
  }
}

/**
 * accepts a readable Stream instance and makes it emit "keypress" events
 */
function emitKeypressEvents(stream, iface = {}) {
  if (stream[kKeypressDecoder]) return;

  stream[kKeypressDecoder] = new ChunkDecoder();

  stream[kEscapeDecoder] = emitKeys(stream);
  stream[kEscapeDecoder].next();

  const triggerEscape = () => stream[kEscapeDecoder].next('');
  const { escapeCodeTimeout = ESCAPE_CODE_TIMEOUT } = iface;
  let timeoutId;

  function onData(input) {
    if (stream.listenerCount('keypress') > 0) {
      const string = stream[kKeypressDecoder].write(input);
      if (string) {
        clearTimeout(timeoutId);

        // This supports characters of length 2.
        iface[kSawKeyPress] = charLengthAt(string, 0) === string.length;
        iface.isCompletionEnabled = false;

        let length = 0;
        for (const character of string) {
          length += character.length;
          if (length === string.length) {
            iface.isCompletionEnabled = true;
          }

          try {
            stream[kEscapeDecoder].next(character);
            // Escape letter at the tail position
            if (length === string.length && character === kEscape) {
              timeoutId = setTimeout(triggerEscape, escapeCodeTimeout);
            }
          } catch (err) {
            // If the generator throws (it could happen in the `keypress`
            // event), we need to restart it.
            stream[kEscapeDecoder] = emitKeys(stream);
            stream[kEscapeDecoder].next();
            throw err;
          }
        }
      }
    } else {
      // Nobody's watching anyway
      stream.removeListener('data', onData);
      stream.on('newListener', onNewListener);
    }
  }

  function onNewListener(event) {
    if (event === 'keypress') {
      stream.on('data', onData);
      stream.removeListener('newListener', onNewListener);
    }
  }

  if (stream.listenerCount('keypress') > 0) {
    stream.on('data', onData);
  } else {
    stream.on('newListener', onNewListener);
  }
}

// ---------------------------------------------------------------------------
// Cursor helpers
// ---------------------------------------------------------------------------

function invalidArgValue(name, value) {
  return makeNodeError(TypeError, 'ERR_INVALID_ARG_VALUE',
    `The argument '${name}' is invalid. Received ${String(value)}`);
}

function validateCallback(callback) {
  if (callback !== undefined && typeof callback !== 'function') {
    throw invalidArgType('callback', 'of type function', callback);
  }
}

/**
 * moves the cursor to the x and y coordinate on the given stream
 */
function cursorTo(stream, x, y, callback) {
  if (callback !== undefined) validateCallback(callback);

  if (typeof y === 'function') {
    callback = y;
    y = undefined;
  }

  if (Number.isNaN(x)) throw invalidArgValue('x', x);
  if (Number.isNaN(y)) throw invalidArgValue('y', y);

  if (stream == null || (typeof x !== 'number' && typeof y !== 'number')) {
    if (typeof callback === 'function') nextTick(callback, null);
    return true;
  }

  if (typeof x !== 'number') {
    throw makeNodeError(TypeError, 'ERR_INVALID_CURSOR_POS',
      'Cannot set cursor row without setting its column');
  }

  const data = typeof y !== 'number' ? CSI`${x + 1}G` : CSI`${y + 1};${x + 1}H`;
  return stream.write(data, callback);
}

/**
 * moves the cursor relative to its current location
 */
function moveCursor(stream, dx, dy, callback) {
  if (callback !== undefined) validateCallback(callback);

  if (stream == null || !(dx || dy)) {
    if (typeof callback === 'function') nextTick(callback, null);
    return true;
  }

  let data = '';

  if (dx < 0) {
    data += CSI`${-dx}D`;
  } else if (dx > 0) {
    data += CSI`${dx}C`;
  }

  if (dy < 0) {
    data += CSI`${-dy}A`;
  } else if (dy > 0) {
    data += CSI`${dy}B`;
  }

  return stream.write(data, callback);
}

/**
 * clears the current line the cursor is on:
 *   -1 for left of the cursor
 *   +1 for right of the cursor
 *    0 for the entire line
 */
function clearLine(stream, dir, callback) {
  if (callback !== undefined) validateCallback(callback);

  if (stream === null || stream === undefined) {
    if (typeof callback === 'function') nextTick(callback, null);
    return true;
  }

  const type =
    dir < 0 ? CSI.kClearToLineBeginning : dir > 0 ? CSI.kClearToLineEnd : CSI.kClearLine;
  return stream.write(type, callback);
}

/**
 * clears the screen from the current position of the cursor down
 */
function clearScreenDown(stream, callback) {
  if (callback !== undefined) validateCallback(callback);

  if (stream === null || stream === undefined) {
    if (typeof callback === 'function') nextTick(callback, null);
    return true;
  }

  return stream.write(CSI.kClearScreenDown, callback);
}

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

function useAfterClose() {
  return makeNodeError(Error, 'ERR_USE_AFTER_CLOSE', 'readline was closed');
}

function Interface(input, output, completer, terminal) {
  if (!(this instanceof Interface)) {
    return new Interface(input, output, completer, terminal);
  }

  EventEmitter.call(this);

  this.isCompletionEnabled = true;
  this.escapeCodeTimeout = ESCAPE_CODE_TIMEOUT;
  this.tabSize = 8;

  let history;
  let historySize;
  let removeHistoryDuplicates = false;
  let crlfDelay;
  let prompt = '> ';
  let signal;

  if (input?.input) {
    // An options object was given
    output = input.output;
    completer = input.completer;
    terminal = input.terminal;
    history = input.history;
    historySize = input.historySize;
    signal = input.signal;
    if (input.tabSize !== undefined) {
      if (typeof input.tabSize !== 'number' || !Number.isInteger(input.tabSize) || input.tabSize < 1) {
        throw makeNodeError(RangeError, 'ERR_OUT_OF_RANGE',
          `The value of "tabSize" is out of range. It must be >= 1 && <= 4294967295. Received ${input.tabSize}`);
      }
      this.tabSize = input.tabSize;
    }
    removeHistoryDuplicates = input.removeHistoryDuplicates;
    if (input.prompt !== undefined) prompt = input.prompt;
    if (input.escapeCodeTimeout !== undefined) {
      if (Number.isFinite(input.escapeCodeTimeout)) {
        this.escapeCodeTimeout = input.escapeCodeTimeout;
      } else {
        throw makeNodeError(TypeError, 'ERR_INVALID_ARG_VALUE',
          `The property 'input.escapeCodeTimeout' is invalid. Received ${input.escapeCodeTimeout}`);
      }
    }
    if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
      throw invalidArgType('options.signal', 'an instance of AbortSignal', signal);
    }
    crlfDelay = input.crlfDelay;
    input = input.input;
  }

  if (completer !== undefined && typeof completer !== 'function') {
    throw makeNodeError(TypeError, 'ERR_INVALID_ARG_VALUE',
      `The argument 'completer' is invalid. Received ${String(completer)}`);
  }

  if (history === undefined) {
    history = [];
  } else if (!Array.isArray(history)) {
    throw invalidArgType('history', 'an instance of Array', history);
  }

  if (historySize === undefined) {
    historySize = 30;
  }

  if (typeof historySize !== 'number' || Number.isNaN(historySize) || historySize < 0) {
    throw makeNodeError(RangeError, 'ERR_INVALID_ARG_VALUE',
      `The argument 'historySize' must be a positive number. Received ${String(historySize)}`);
  }

  // Backwards compat; check the isTTY prop of the output stream
  //  when `terminal` was not specified
  if (terminal === undefined && !(output === null || output === undefined)) {
    terminal = !!output.isTTY;
  }

  const self = this;

  this.line = '';
  this.output = output;
  this.input = input;
  this.history = history;
  this.historySize = historySize;
  this.removeHistoryDuplicates = !!removeHistoryDuplicates;
  this.crlfDelay = crlfDelay ? Math.max(kMincrlfDelay, crlfDelay) : kMincrlfDelay;

  this.completer = completer;

  this.setPrompt(prompt);

  this.terminal = !!terminal;

  this._sawReturnAt = 0;
  this._lineBuffer = null;
  this._decoder = new ChunkDecoder();
  this._questionCallback = null;
  this._oldPrompt = '';
  this._previousKey = null;
  this._killRing = [];
  this._undoStack = [];
  this._redoStack = [];
  this._killRingCursor = 0;
  this.cursor = 0;
  this.historyIndex = -1;
  this._substringSearch = null;
  this.prevRows = 0;
  // Lines emitted before anyone consumes them through the async iterator are
  // buffered here (unlike Node, which drops them) so that
  // `for await (const line of rl)` after an `await` does not lose input.
  this[kPreBuffer] = [];

  function onerror(err) {
    self.emit('error', err);
  }

  function ondata(data) {
    self._normalWrite(data);
  }

  function onend() {
    const tail = self._decoder.end();
    if (tail) self._normalWrite(tail);
    if (typeof self._lineBuffer === 'string' && self._lineBuffer.length > 0) {
      self._onLine(self._lineBuffer);
      self._lineBuffer = null;
    }
    self.close();
  }

  function ontermend() {
    if (typeof self.line === 'string' && self.line.length > 0) {
      self._onLine(self.line);
    }
    self.close();
  }

  function onkeypress(s, key) {
    self._ttyWrite(s, key);
    if (key && key.sequence) {
      // If the key.sequence is half of a surrogate pair
      // (>= 0xd800 and <= 0xdfff), refresh the line so
      // the character is displayed appropriately.
      const ch = key.sequence.codePointAt(0);
      if (ch >= 0xd800 && ch <= 0xdfff) self._refreshLine();
    }
  }

  function onresize() {
    self._refreshLine();
  }

  function onSelfCloseWithoutTerminal() {
    input.removeListener('data', ondata);
    input.removeListener('error', onerror);
    input.removeListener('end', onend);
  }

  function onSelfCloseWithTerminal() {
    input.removeListener('keypress', onkeypress);
    input.removeListener('error', onerror);
    input.removeListener('end', ontermend);
    if (output !== null && output !== undefined && typeof output.removeListener === 'function') {
      output.removeListener('resize', onresize);
    }
  }

  if (input && typeof input.on === 'function') {
    input.on('error', onerror);

    if (!this.terminal) {
      input.on('data', ondata);
      input.on('end', onend);
      this.once('close', onSelfCloseWithoutTerminal);
    } else {
      emitKeypressEvents(input, this);

      // `input` usually refers to stdin
      input.on('keypress', onkeypress);
      input.on('end', ontermend);

      this._setRawMode(true);
      this.terminal = true;

      if (output !== null && output !== undefined && typeof output.on === 'function') {
        output.on('resize', onresize);
      }

      this.once('close', onSelfCloseWithTerminal);
    }
  }

  if (signal) {
    const onAborted = () => self.close();
    if (signal.aborted) {
      nextTick(onAborted);
    } else {
      signal.addEventListener('abort', onAborted, { once: true });
      self.once('close', () => signal.removeEventListener('abort', onAborted));
    }
  }

  // Current line
  this.line = '';

  if (input && typeof input.resume === 'function') input.resume();
}

Object.setPrototypeOf(Interface.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Interface, EventEmitter);

Object.defineProperty(Interface.prototype, 'columns', {
  __proto__: null,
  configurable: true,
  enumerable: true,
  get() {
    if (this.output && this.output.columns) return this.output.columns;
    return Infinity;
  },
});

Interface.prototype.setPrompt = function setPrompt(prompt) {
  this._prompt = prompt;
};

Interface.prototype.getPrompt = function getPrompt() {
  return this._prompt;
};

Interface.prototype._setRawMode = function _setRawMode(mode) {
  const wasInRawMode = this.input?.isRaw;
  if (typeof this.input?.setRawMode === 'function') {
    this.input.setRawMode(mode);
  }
  return wasInRawMode;
};

Interface.prototype.prompt = function prompt(preserveCursor) {
  if (this.paused) this.resume();
  if (this.terminal && globalThis.process?.env?.TERM !== 'dumb') {
    if (!preserveCursor) this.cursor = 0;
    this._refreshLine();
  } else {
    this._writeToOutput(this._prompt);
  }
};

Interface.prototype._question = function _question(query, cb) {
  if (this.closed) {
    throw useAfterClose();
  }
  if (this._questionCallback) {
    this.prompt();
  } else {
    this._oldPrompt = this._prompt;
    this.setPrompt(query);
    this._questionCallback = cb;
    this.prompt();
  }
};

Interface.prototype._questionCancel = function _questionCancel() {
  if (this._questionCallback) {
    this._questionCallback = null;
    this.setPrompt(this._oldPrompt);
    this.clearLine();
  }
};

Interface.prototype.question = function question(query, options, cb) {
  cb = typeof options === 'function' ? options : cb;
  if (options !== null && typeof options === 'object') {
    const { signal } = options;
    if (signal) {
      if (typeof signal !== 'object' || !('aborted' in signal)) {
        throw invalidArgType('options.signal', 'an instance of AbortSignal', signal);
      }
      if (signal.aborted) return;
      const onAbort = () => {
        this._questionCancel();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const originalCb = cb;
      cb = typeof cb === 'function' ? (answer) => {
        cleanup();
        return originalCb(answer);
      } : cleanup;
    }
  }
  if (typeof cb === 'function') {
    this._question(query, cb);
  }
};

Interface.prototype.question[Symbol.for('nodejs.util.promisify.custom')] =
  function question(query, options) {
    return new Promise((resolve, reject) => {
      let cb = resolve;
      if (options?.signal) {
        if (options.signal.aborted) {
          return reject(new AbortError(undefined, { cause: options.signal.reason }));
        }
        const onAbort = () => {
          reject(new AbortError(undefined, { cause: options.signal.reason }));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        cb = (answer) => {
          options.signal.removeEventListener('abort', onAbort);
          resolve(answer);
        };
      }
      this.question(query, options, cb);
    });
  };

Interface.prototype._onLine = function _onLine(line) {
  if (this._questionCallback) {
    const cb = this._questionCallback;
    this._questionCallback = null;
    this[kQuestionReject] = null;
    this.setPrompt(this._oldPrompt);
    cb(line);
  } else {
    if (this[kPreBuffer] && this.listenerCount('line') === 0) {
      this[kPreBuffer].push(line);
    }
    this.emit('line', line);
  }
};

Interface.prototype._writeToOutput = function _writeToOutput(stringToWrite) {
  if (typeof stringToWrite !== 'string') {
    throw invalidArgType('stringToWrite', 'of type string', stringToWrite);
  }
  if (this.output !== null && this.output !== undefined) {
    this.output.write(stringToWrite);
  }
};

Interface.prototype._addHistory = function _addHistory() {
  if (this.line.length === 0) return '';

  // If the history is disabled then return the line
  if (this.historySize === 0) return this.line;

  // If the trimmed line is empty then return the line
  if (this.line.trim().length === 0) return this.line;

  if (this.history.length === 0 || this.history[0] !== this.line) {
    if (this.removeHistoryDuplicates) {
      // Remove older history line if identical to new one
      const dupIndex = this.history.indexOf(this.line);
      if (dupIndex !== -1) this.history.splice(dupIndex, 1);
    }

    this.history.unshift(this.line);

    // Only store so many
    if (this.history.length > this.historySize) this.history.pop();
  }

  this.historyIndex = -1;

  // The listener could change the history object, possibly
  // to remove the last added entry if it is sensitive and should
  // not be persisted in the history, like a password
  const line = this.history[0];

  // Emit history event to notify listeners of update
  this.emit('history', this.history);

  return line;
};

Interface.prototype._refreshLine = function _refreshLine() {
  // line length
  const line = this._prompt + this.line;
  const dispPos = this._getDisplayPos(line);
  const lineCols = dispPos.cols;
  const lineRows = dispPos.rows;

  // cursor position
  const cursorPos = this.getCursorPos();

  // First move to the bottom of the current line, based on cursor pos
  const prevRows = this.prevRows || 0;
  if (prevRows > 0) {
    moveCursor(this.output, 0, -prevRows);
  }

  // Cursor to left edge.
  cursorTo(this.output, 0);
  // erase data
  clearScreenDown(this.output);

  // Write the prompt and the current buffer content.
  this._writeToOutput(line);

  // Force terminal to allocate a new line
  if (lineCols === 0) {
    this._writeToOutput(' ');
  }

  // Move cursor to original position.
  cursorTo(this.output, cursorPos.cols);

  const diff = lineRows - cursorPos.rows;
  if (diff > 0) {
    moveCursor(this.output, 0, -diff);
  }

  this.prevRows = cursorPos.rows;
};

Interface.prototype.close = function close() {
  if (this.closed) return;
  this.pause();
  if (this.terminal) {
    this._setRawMode(false);
  }
  this.closed = true;
  this.emit('close');
};

Interface.prototype.pause = function pause() {
  if (this.paused) return;
  this.input?.pause?.();
  this.paused = true;
  this.emit('pause');
  return this;
};

Interface.prototype.resume = function resume() {
  if (!this.paused) return;
  this.input?.resume?.();
  this.paused = false;
  this.emit('resume');
  return this;
};

Interface.prototype.write = function write(d, key) {
  if (this.paused) this.resume();
  if (this.terminal) {
    this._ttyWrite(d, key);
  } else {
    this._normalWrite(d);
  }
};

Interface.prototype._normalWrite = function _normalWrite(b) {
  if (b === undefined) {
    return;
  }
  let string = this._decoder.write(b);
  if (this._sawReturnAt && now() - this._sawReturnAt <= this.crlfDelay) {
    if (string.codePointAt(0) === 10) string = string.slice(1);
    this._sawReturnAt = 0;
  }

  // Run test() on the new string chunk, not on the entire line buffer.
  lineEnding.lastIndex = 0;
  let newPartContainsEnding = lineEnding.exec(string);
  if (newPartContainsEnding !== null) {
    if (this._lineBuffer) {
      string = this._lineBuffer + string;
      this._lineBuffer = null;
      lineEnding.lastIndex = 0; // Start the search from the beginning of the string.
      newPartContainsEnding = lineEnding.exec(string);
    }
    this._sawReturnAt = string.endsWith('\r') ? now() : 0;

    const indexes = [0, newPartContainsEnding.index, lineEnding.lastIndex];
    let nextMatch;
    while ((nextMatch = lineEnding.exec(string)) !== null) {
      indexes.push(nextMatch.index, lineEnding.lastIndex);
    }
    const lastIndex = indexes.length - 1;
    // Either '' or (conceivably) the unfinished portion of the next line
    this._lineBuffer = string.slice(indexes[lastIndex]);
    for (let i = 1; i < lastIndex; i += 2) {
      this._onLine(string.slice(indexes[i - 1], indexes[i]));
      if (this.closed) break;
    }
  } else if (string) {
    // No newlines this time, save what we have for next time
    if (this._lineBuffer) {
      this._lineBuffer += string;
    } else {
      this._lineBuffer = string;
    }
  }
};

Interface.prototype._insertString = function _insertString(c) {
  this._beforeEdit(this.line, this.cursor);
  if (!this.isCompletionEnabled && this.cursor === this.line.length) {
    // Part of a multi-character chunk (e.g. paste): skip the refresh logic.
    this.line += c;
    this.cursor += c.length;
    this._writeToOutput(c);
    return;
  }
  if (this.cursor < this.line.length) {
    const beg = this.line.slice(0, this.cursor);
    const end = this.line.slice(this.cursor, this.line.length);
    this.line = beg + c + end;
    this.cursor += c.length;
    this._refreshLine();
  } else {
    const oldPos = this.getCursorPos();
    this.line += c;
    this.cursor += c.length;
    const newPos = this.getCursorPos();

    if (oldPos.rows < newPos.rows) {
      this._refreshLine();
    } else {
      this._writeToOutput(c);
    }
  }
};

Interface.prototype._tabComplete = function _tabComplete(lastKeypressWasTab) {
  this.pause();
  const string = this.line.slice(0, this.cursor);
  const done = (err, value) => {
    this.resume();
    if (err) {
      this._writeToOutput(`Tab completion error: ${err && err.stack ? err.stack : String(err)}`);
      return;
    }
    this._tabCompleter(lastKeypressWasTab, value);
  };
  if (this.completer.length === 2) {
    this.completer(string, done);
    return;
  }
  let value;
  try {
    value = this.completer(string);
  } catch (err) {
    done(err);
    return;
  }
  if (value && typeof value.then === 'function') {
    value.then((v) => done(null, v), (err) => done(err));
  } else {
    done(null, value);
  }
};

Interface.prototype._tabCompleter = function _tabCompleter(lastKeypressWasTab, value) {
  const completions = value?.[0];
  const completeOn = value?.[1] ?? '';
  // Result and the text that was completed.
  if (!completions || completions.length === 0) {
    return;
  }

  // If there is a common prefix to all matches, then apply that portion.
  const prefix = commonPrefix(completions.filter((e) => e !== ''));
  if (prefix.startsWith(completeOn) && prefix.length > completeOn.length) {
    this._insertString(prefix.slice(completeOn.length));
    return;
  } else if (!completeOn.startsWith(prefix)) {
    this.line = this.line.slice(0, this.cursor - completeOn.length) +
                prefix +
                this.line.slice(this.cursor, this.line.length);
    this.cursor = this.cursor - completeOn.length + prefix.length;
    this._refreshLine();
    return;
  }

  if (!lastKeypressWasTab) {
    return;
  }

  // Apply/show completions.
  const completionsWidth = completions.map((e) => getStringWidth(e));
  const width = Math.max(...completionsWidth) + 2; // 2 space padding
  let maxColumns = Math.floor(this.columns / width) || 1;
  if (maxColumns === Infinity) {
    maxColumns = 1;
  }
  let output = '\r\n';
  let lineIndex = 0;
  let whitespace = 0;
  for (let i = 0; i < completions.length; i++) {
    const completion = completions[i];
    if (completion === '' || lineIndex === maxColumns) {
      output += '\r\n';
      lineIndex = 0;
      whitespace = 0;
    } else {
      output += ' '.repeat(whitespace);
    }
    if (completion !== '') {
      output += completion;
      whitespace = width - completionsWidth[i];
      lineIndex++;
    } else {
      output += '\r\n';
    }
  }
  if (lineIndex !== 0) {
    output += '\r\n\r\n';
  }
  this._writeToOutput(output);
  this._refreshLine();
};

Interface.prototype._wordLeft = function _wordLeft() {
  if (this.cursor > 0) {
    // Reverse the string and match a word near beginning
    // to avoid quadratic time complexity
    const leading = this.line.slice(0, this.cursor);
    const reversed = Array.from(leading).reverse().join('');
    const match = /^\s*(?:[^\w\s]+|\w+)?/.exec(reversed);
    this._moveCursor(-match[0].length);
  }
};

Interface.prototype._wordRight = function _wordRight() {
  if (this.cursor < this.line.length) {
    const trailing = this.line.slice(this.cursor);
    const match = /^(?:\s+|[^\w\s]+|\w+)\s*/.exec(trailing);
    this._moveCursor(match[0].length);
  }
};

Interface.prototype._deleteLeft = function _deleteLeft() {
  if (this.cursor > 0 && this.line.length > 0) {
    this._beforeEdit(this.line, this.cursor);
    // The number of UTF-16 units comprising the character to the left
    const charSize = charLengthLeft(this.line, this.cursor);
    this.line = this.line.slice(0, this.cursor - charSize) +
                this.line.slice(this.cursor, this.line.length);

    this.cursor -= charSize;
    this._refreshLine();
  }
};

Interface.prototype._deleteRight = function _deleteRight() {
  if (this.cursor < this.line.length) {
    this._beforeEdit(this.line, this.cursor);
    // The number of UTF-16 units comprising the character to the left
    const charSize = charLengthAt(this.line, this.cursor);
    this.line = this.line.slice(0, this.cursor) +
                this.line.slice(this.cursor + charSize, this.line.length);
    this._refreshLine();
  }
};

Interface.prototype._deleteWordLeft = function _deleteWordLeft() {
  if (this.cursor > 0) {
    this._beforeEdit(this.line, this.cursor);
    // Reverse the string and match a word near beginning
    // to avoid quadratic time complexity
    let leading = this.line.slice(0, this.cursor);
    const reversed = Array.from(leading).reverse().join('');
    const match = /^\s*(?:[^\w\s]+|\w+)?/.exec(reversed);
    leading = leading.slice(0, leading.length - match[0].length);
    this.line = leading + this.line.slice(this.cursor, this.line.length);
    this.cursor = leading.length;
    this._refreshLine();
  }
};

Interface.prototype._deleteWordRight = function _deleteWordRight() {
  if (this.cursor < this.line.length) {
    this._beforeEdit(this.line, this.cursor);
    const trailing = this.line.slice(this.cursor);
    const match = /^(?:\s+|\W+|\w+)\s*/.exec(trailing);
    this.line = this.line.slice(0, this.cursor) + trailing.slice(match[0].length);
    this._refreshLine();
  }
};

Interface.prototype._deleteLineLeft = function _deleteLineLeft() {
  this._beforeEdit(this.line, this.cursor);
  const del = this.line.slice(0, this.cursor);
  this.line = this.line.slice(this.cursor);
  this.cursor = 0;
  this._pushToKillRing(del);
  this._refreshLine();
};

Interface.prototype._deleteLineRight = function _deleteLineRight() {
  this._beforeEdit(this.line, this.cursor);
  const del = this.line.slice(this.cursor);
  this.line = this.line.slice(0, this.cursor);
  this._pushToKillRing(del);
  this._refreshLine();
};

Interface.prototype._pushToKillRing = function _pushToKillRing(del) {
  if (!del || del === this._killRing[0]) return;
  this._killRing.unshift(del);
  this._killRingCursor = 0;
  while (this._killRing.length > 32) this._killRing.pop();
};

Interface.prototype._yank = function _yank() {
  if (this._killRing.length > 0) {
    this._yanking = true;
    this._insertString(this._killRing[this._killRingCursor]);
  }
};

Interface.prototype._yankPop = function _yankPop() {
  if (!this._yanking) return;
  if (this._killRing.length > 1) {
    const lastYank = this._killRing[this._killRingCursor];
    this._killRingCursor++;
    if (this._killRingCursor >= this._killRing.length) this._killRingCursor = 0;
    const currentYank = this._killRing[this._killRingCursor];
    const head = this.line.slice(0, this.cursor - lastYank.length);
    const tail = this.line.slice(this.cursor);
    this.line = head + currentYank + tail;
    this.cursor = head.length + currentYank.length;
    this._refreshLine();
  }
};

Interface.prototype.clearLine = function clearLine() {
  this._moveCursor(+Infinity);
  this._writeToOutput('\r\n');
  this.line = '';
  this.cursor = 0;
  this.prevRows = 0;
};

Interface.prototype._beforeEdit = function _beforeEdit(oldText, oldCursor) {
  if (this._undoStack.push({ text: oldText, cursor: oldCursor }) > 2048) {
    this._undoStack.shift();
  }
};

Interface.prototype._undo = function _undo() {
  if (this._undoStack.length <= 0) return;
  this._redoStack.push({ text: this.line, cursor: this.cursor });
  const entry = this._undoStack.pop();
  this.line = entry.text;
  this.cursor = entry.cursor;
  this._refreshLine();
};

Interface.prototype._redo = function _redo() {
  if (this._redoStack.length <= 0) return;
  this._undoStack.push({ text: this.line, cursor: this.cursor });
  const entry = this._redoStack.pop();
  this.line = entry.text;
  this.cursor = entry.cursor;
  this._refreshLine();
};

Interface.prototype._line = function _line() {
  const line = this._addHistory();
  this._undoStack = [];
  this._redoStack = [];
  this.clearLine();
  this._onLine(line);
};

Interface.prototype._historyNext = function _historyNext() {
  if (this.historyIndex >= 0) {
    this._beforeEdit(this.line, this.cursor);
    const search = this._substringSearch || '';
    let index = this.historyIndex - 1;
    while (index >= 0 &&
           (!this.history[index].startsWith(search) ||
             this.line === this.history[index])) {
      index--;
    }
    if (index === -1) {
      this.line = search;
    } else {
      this.line = this.history[index];
    }
    this.historyIndex = index;
    this.cursor = this.line.length; // Set cursor to end of line.
    this._refreshLine();
  }
};

Interface.prototype._historyPrev = function _historyPrev() {
  if (this.historyIndex < this.history.length && this.history.length) {
    this._beforeEdit(this.line, this.cursor);
    const search = this._substringSearch || '';
    let index = this.historyIndex + 1;
    while (index < this.history.length &&
           (!this.history[index].startsWith(search) ||
             this.line === this.history[index])) {
      index++;
    }
    if (index === this.history.length) {
      this.line = search;
    } else {
      this.line = this.history[index];
    }
    this.historyIndex = index;
    this.cursor = this.line.length; // Set cursor to end of line.
    this._refreshLine();
  }
};

// Returns the last character's display position of the given string
Interface.prototype._getDisplayPos = function _getDisplayPos(str) {
  let offset = 0;
  const col = this.columns;
  let rows = 0;
  str = stripVTControlCharacters(str);
  for (const char of str) {
    if (char === '\n') {
      // Rows must be incremented by 1 even if offset = 0 or col = +Infinity.
      rows += Math.ceil(offset / col) || 1;
      offset = 0;
      continue;
    }
    // Tabs must be aligned by an offset of the tab size.
    if (char === '\t') {
      offset += this.tabSize - (offset % this.tabSize);
      continue;
    }
    const width = getStringWidth(char, false /* stripVTControlCharacters */);
    if (width === 0 || width === 1) {
      offset += width;
    } else { // width === 2
      if ((offset + 1) % col === 0) {
        offset++;
      }
      offset += 2;
    }
  }
  const cols = offset % col;
  rows += (offset - cols) / col;
  return { cols, rows };
};

// Returns current cursor's position and line
Interface.prototype.getCursorPos = function getCursorPos() {
  const strBeforeCursor = this._prompt + this.line.slice(0, this.cursor);
  return this._getDisplayPos(strBeforeCursor);
};
Interface.prototype._getCursorPos = Interface.prototype.getCursorPos;

// This function moves cursor dx places to the right
// (-dx for left) and refreshes the line if it is needed.
Interface.prototype._moveCursor = function _moveCursor(dx) {
  if (dx === 0) {
    return;
  }
  const oldPos = this.getCursorPos();
  this.cursor += dx;

  // Bounds check
  if (this.cursor < 0) {
    this.cursor = 0;
  } else if (this.cursor > this.line.length) {
    this.cursor = this.line.length;
  }

  const newPos = this.getCursorPos();

  // Check if cursor stayed on the line.
  if (oldPos.rows === newPos.rows) {
    const diffWidth = newPos.cols - oldPos.cols;
    moveCursor(this.output, diffWidth, 0);
  } else {
    this._refreshLine();
  }
};

// Handle a write from the tty
Interface.prototype._ttyWrite = function _ttyWrite(s, key) {
  const previousKey = this._previousKey;
  key = key || {};
  this._previousKey = key;

  if (!key.meta || key.name !== 'y') {
    // Reset yanking state unless we are doing yank pop.
    this._yanking = false;
  }

  if (typeof key.sequence === 'string') {
    switch (key.sequence.codePointAt(0)) {
      case 0x1f:
        this._undo();
        return;
      case 0x1e:
        this._redo();
        return;
      default:
        break;
    }
  }

  // Ignore escape key, fixes
  // https://github.com/nodejs/node-v0.x-archive/issues/2876.
  if (key.name === 'escape') return;

  // Activate or deactivate substring search.
  if ((key.name === 'up' || key.name === 'down') && !key.ctrl && !key.meta && !key.shift) {
    if (this._substringSearch === null) {
      this._substringSearch = this.line.slice(0, this.cursor);
    }
  } else if (this._substringSearch !== null) {
    this._substringSearch = null;
    // Reset the index in case there's no match.
    if (this.history.length === this.historyIndex) {
      this.historyIndex = -1;
    }
  }

  if (key.ctrl && key.shift) {
    /* Control and shift pressed */
    switch (key.name) {
      // TODO(BridgeAR): The transmitted escape sequence is `\b` and that is
      // identical to <ctrl>-h. It should have a unique escape sequence.
      case 'backspace':
        this._deleteLineLeft();
        break;

      case 'delete':
        this._deleteLineRight();
        break;
    }
  } else if (key.ctrl) {
    /* Control key pressed */

    switch (key.name) {
      case 'c':
        if (this.listenerCount('SIGINT') > 0) {
          this.emit('SIGINT');
        } else {
          // This readline instance is finished
          this.close();
          this[kQuestionReject]?.(new AbortError('Aborted with Ctrl+C'));
        }
        break;

      case 'h': // delete left
        this._deleteLeft();
        break;

      case 'd': // delete right or EOF
        if (this.cursor === 0 && this.line.length === 0) {
          // This readline instance is finished
          this.close();
        } else if (this.cursor < this.line.length) {
          this._deleteRight();
        }
        break;

      case 'u': // Delete from current to start of line
        this._deleteLineLeft();
        break;

      case 'k': // Delete from current to end of line
        this._deleteLineRight();
        break;

      case 'a': // Go to the start of the line
        this._moveCursor(-Infinity);
        break;

      case 'e': // Go to the end of the line
        this._moveCursor(+Infinity);
        break;

      case 'b': // back one character
        this._moveCursor(-charLengthLeft(this.line, this.cursor));
        break;

      case 'f': // Forward one character
        this._moveCursor(+charLengthAt(this.line, this.cursor));
        break;

      case 'l':
        // Clear the whole screen
        cursorTo(this.output, 0, 0);
        clearScreenDown(this.output);
        this._refreshLine();
        break;

      case 'n':
        this._historyNext();
        break;

      case 'p':
        this._historyPrev();
        break;

      case 'y':
        this._yank();
        break;

      case 'z':
        if (this.listenerCount('SIGTSTP') > 0) {
          this.emit('SIGTSTP');
        }
        // No job control in the browser; otherwise ignore.
        break;

      case 'w': // Delete backwards to a word boundary
      case 'backspace':
        this._deleteWordLeft();
        break;

      case 'delete': // Delete forward to a word boundary
        this._deleteWordRight();
        break;

      case 'left':
        this._wordLeft();
        break;

      case 'right':
        this._wordRight();
        break;
    }
  } else if (key.meta) {
    /* Meta key pressed */

    switch (key.name) {
      case 'b': // backward word
        this._wordLeft();
        break;

      case 'f': // forward word
        this._wordRight();
        break;

      case 'd': // delete forward word
      case 'delete':
        this._deleteWordRight();
        break;

      case 'backspace': // Delete backwards to a word boundary
        this._deleteWordLeft();
        break;

      case 'y': // Doing yank pop
        this._yankPop();
        break;
    }
  } else {
    /* No modifier keys used */

    // \r bookkeeping is only relevant if a \n comes right after.
    if (this._sawReturnAt && key.name !== 'enter') this._sawReturnAt = 0;

    switch (key.name) {
      case 'return':
        this._sawReturnAt = now();
        this._line();
        break;

      case 'enter':
        // When key interval > crlfDelay
        if (this._sawReturnAt === 0 || now() - this._sawReturnAt > this.crlfDelay) {
          this._line();
        }
        this._sawReturnAt = 0;
        break;

      case 'backspace':
        this._deleteLeft();
        break;

      case 'delete':
        this._deleteRight();
        break;

      case 'left':
        // Obtain the code point to the left
        this._moveCursor(-charLengthLeft(this.line, this.cursor));
        break;

      case 'right':
        this._moveCursor(+charLengthAt(this.line, this.cursor));
        break;

      case 'home':
        this._moveCursor(-Infinity);
        break;

      case 'end':
        this._moveCursor(+Infinity);
        break;

      case 'up':
        this._historyPrev();
        break;

      case 'down':
        this._historyNext();
        break;

      case 'tab':
        // If tab completion enabled, do that...
        if (typeof this.completer === 'function' && this.isCompletionEnabled) {
          const lastKeypressWasTab = previousKey && previousKey.name === 'tab';
          this._tabComplete(lastKeypressWasTab);
          break;
        }
      // falls through
      default:
        if (typeof s === 'string' && s) {
          // Erase state of previous searches.
          lineEnding.lastIndex = 0;
          let nextMatch;
          // Keep track of the end of the last match.
          let lastIndex = 0;
          while ((nextMatch = lineEnding.exec(s)) !== null) {
            this._insertString(s.slice(lastIndex, nextMatch.index));
            ({ lastIndex } = lineEnding);
            this._line();
            // Restore lastIndex as the call to kLine could have mutated it.
            lineEnding.lastIndex = lastIndex;
          }
          // This ensures that the last line is written if it doesn't end in a newline.
          // Note that the last line may be the first line, in which case this still works.
          this._insertString(s.slice(lastIndex));
        }
    }
  }
};

/**
 * Creates an `AsyncIterator` object that iterates through
 * each line in the input stream as a string.
 */
Interface.prototype[Symbol.asyncIterator] = function asyncIterator() {
  if (this[kIterator] !== undefined) return this[kIterator];

  const self = this;
  const highWaterMark = 1024;
  const queue = this[kPreBuffer] || [];
  this[kPreBuffer] = null;
  const waiting = [];
  let finished = this.closed;
  let error = null;
  let pausedByUs = false;

  function onLine(line) {
    if (waiting.length > 0) {
      waiting.shift().resolve({ value: line, done: false });
    } else {
      queue.push(line);
      if (!pausedByUs && queue.length > highWaterMark) {
        pausedByUs = true;
        self.pause();
      }
    }
  }
  function onError(err) {
    if (waiting.length > 0) waiting.shift().reject(err);
    else error = err;
    finish();
  }
  function finish() {
    finished = true;
    self.removeListener('line', onLine);
    self.removeListener('close', finish);
    self.removeListener('error', onError);
    while (waiting.length > 0) waiting.shift().resolve({ value: undefined, done: true });
  }

  if (!finished) {
    this.on('line', onLine);
    this.on('close', finish);
    this.on('error', onError);
  }

  const AsyncIteratorPrototype = Object.getPrototypeOf(
    Object.getPrototypeOf(async function* () {}).prototype);

  const iterator = Object.setPrototypeOf({
    next() {
      if (queue.length > 0) {
        const value = queue.shift();
        if (pausedByUs && queue.length < 1) {
          pausedByUs = false;
          self.resume();
        }
        return Promise.resolve({ value, done: false });
      }
      if (error) {
        const p = Promise.reject(error);
        error = null;
        return p;
      }
      if (finished) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    return() {
      finish();
      queue.length = 0;
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  }, AsyncIteratorPrototype);

  this[kIterator] = iterator;
  return iterator;
};

function createInterface(input, output, completer, terminal) {
  return new Interface(input, output, completer, terminal);
}

// ---------------------------------------------------------------------------
// readline/promises
// ---------------------------------------------------------------------------

class PromisesInterface extends Interface {
  // eslint-disable-next-line no-useless-constructor
  constructor(input, output, completer, terminal) {
    super(input, output, completer, terminal);
  }

  question(query, options = {}) {
    return new Promise((resolve, reject) => {
      let cb = resolve;

      if (options?.signal) {
        const signal = options.signal;
        if (typeof signal !== 'object' || !('aborted' in signal)) {
          throw invalidArgType('options.signal', 'an instance of AbortSignal', signal);
        }
        if (signal.aborted) {
          return reject(new AbortError(undefined, { cause: signal.reason }));
        }
        const onAbort = () => {
          this._questionCancel();
          reject(new AbortError(undefined, { cause: signal.reason }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cb = (answer) => {
          signal.removeEventListener('abort', onAbort);
          resolve(answer);
        };
      }

      this[kQuestionReject] = reject;
      this._question(query, cb);
    });
  }
}

class Readline {
  #autoCommit = false;
  #stream;
  #todo = [];

  constructor(stream, options = undefined) {
    if (stream == null || typeof stream.write !== 'function') {
      throw invalidArgType('stream', 'an instance of Writable', stream);
    }
    this.#stream = stream;
    if (options?.autoCommit != null) {
      if (typeof options.autoCommit !== 'boolean') {
        throw invalidArgType('options.autoCommit', 'of type boolean', options.autoCommit);
      }
      this.#autoCommit = options.autoCommit;
    }
  }

  #push(data) {
    if (this.#autoCommit) {
      nextTick(() => this.#stream.write(data));
    } else {
      this.#todo.push(data);
    }
  }

  cursorTo(x, y = undefined) {
    if (typeof x !== 'number' || !Number.isInteger(x)) throw invalidArgType('x', 'of type number', x);
    if (y !== undefined && (typeof y !== 'number' || !Number.isInteger(y))) {
      throw invalidArgType('y', 'of type number', y);
    }
    this.#push(y === undefined ? CSI`${x + 1}G` : CSI`${y + 1};${x + 1}H`);
    return this;
  }

  moveCursor(dx, dy) {
    if (dx || dy) {
      let data = '';
      if (dx < 0) data += CSI`${-dx}D`;
      else if (dx > 0) data += CSI`${dx}C`;
      if (dy < 0) data += CSI`${-dy}A`;
      else if (dy > 0) data += CSI`${dy}B`;
      this.#push(data);
    }
    return this;
  }

  clearLine(dir) {
    if (typeof dir !== 'number' || ![-1, 0, 1].includes(dir)) {
      throw makeNodeError(TypeError, 'ERR_INVALID_ARG_VALUE',
        `The argument 'dir' must be one of: -1, 0, 1. Received ${String(dir)}`);
    }
    this.#push(dir < 0 ? CSI.kClearToLineBeginning
      : dir > 0 ? CSI.kClearToLineEnd : CSI.kClearLine);
    return this;
  }

  clearScreenDown() {
    this.#push(CSI.kClearScreenDown);
    return this;
  }

  commit() {
    return new Promise((resolve) => {
      this.#stream.write(this.#todo.join(''), () => resolve());
      this.#todo = [];
    });
  }

  rollback() {
    this.#todo = [];
    return this;
  }
}

function promisesCreateInterface(input, output, completer, terminal) {
  return new PromisesInterface(input, output, completer, terminal);
}

const promises = {
  Interface: PromisesInterface,
  Readline,
  createInterface: promisesCreateInterface,
};

const readline = {
  Interface,
  clearLine,
  clearScreenDown,
  createInterface,
  cursorTo,
  emitKeypressEvents,
  moveCursor,
  promises,
};

export default readline;
export {
  Interface,
  clearLine,
  clearScreenDown,
  createInterface,
  cursorTo,
  emitKeypressEvents,
  moveCursor,
  promises,
};
