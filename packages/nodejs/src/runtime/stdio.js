// process.stdin / stdout / stderr backed by kernel file descriptors.
import { Readable, Writable } from '../node/stream.js';
import { Buffer } from '../node/buffer.js';
import process from './process-core.js';
import { rt, sys, msg, on, ref, unref } from './rt.js';

function toBytes(chunk, encoding) {
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding || 'utf8');
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk));
}

// Worker threads started with `stdout: true` / `stderr: true` send that output to their Worker object
// instead of the process' fds (see worker.js); everything else goes to the kernel.
function writeOut(fd, bytes) {
  const sink = rt.stdioSink?.[fd];
  if (sink) sink(bytes);
  else msg('write', { fd }, bytes);
}

export class WriteStream extends Writable {
  constructor(fd, isTTY) {
    super({ decodeStrings: false, emitClose: false, autoDestroy: false });
    this.fd = fd;
    this.isTTY = !!isTTY;
    this._type = isTTY ? 'tty' : 'pipe';
    this.columns = isTTY ? rt.init?.columns || 80 : undefined;
    this.rows = isTTY ? rt.init?.rows || 24 : undefined;
    if (!isTTY) {
      delete this.columns;
      delete this.rows;
    }
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (this.destroyed || this.writableEnded) {
      return super.write(chunk, encoding, cb);
    }
    const bytes = toBytes(chunk, encoding);
    if (bytes.length) writeOut(this.fd, bytes);
    if (cb) process.nextTick(cb, null);
    return true;
  }
  _write(chunk, encoding, cb) {
    const bytes = toBytes(chunk, encoding);
    if (bytes.length) writeOut(this.fd, bytes);
    cb();
  }
  getWindowSize() {
    return [this.columns || 80, this.rows || 24];
  }
  hasColors(count = 16, env) {
    if (typeof count === 'object') {
      env = count;
      count = 16;
    }
    return this.getColorDepth(env) >= Math.log2(count);
  }
  getColorDepth(env = process.env) {
    if (env.FORCE_COLOR === '0' || env.NO_COLOR !== undefined) return 1;
    if (env.FORCE_COLOR) return { 1: 4, 2: 8, 3: 24 }[env.FORCE_COLOR] || 4;
    if (!this.isTTY) return 1;
    if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') return 24;
    if (/256/.test(env.TERM || '')) return 8;
    return 4;
  }
  clearLine(dir, cb) {
    const s = dir < 0 ? '\x1b[1K' : dir > 0 ? '\x1b[0K' : '\x1b[2K';
    return this.write(s, cb);
  }
  clearScreenDown(cb) {
    return this.write('\x1b[0J', cb);
  }
  cursorTo(x, y, cb) {
    if (typeof y === 'function') {
      cb = y;
      y = undefined;
    }
    return this.write(typeof y === 'number' ? `\x1b[${y + 1};${x + 1}H` : `\x1b[${x + 1}G`, cb);
  }
  moveCursor(dx, dy, cb) {
    let s = '';
    if (dx < 0) s += `\x1b[${-dx}D`;
    else if (dx > 0) s += `\x1b[${dx}C`;
    if (dy < 0) s += `\x1b[${-dy}A`;
    else if (dy > 0) s += `\x1b[${dy}B`;
    return this.write(s, cb);
  }
  _destroy(err, cb) {
    cb(err);
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  // net.Socket-ish surface used by some libraries
  get writableHighWaterMark() {
    return 16384;
  }
  setBlocking() {}
}

export class ReadStream extends Readable {
  constructor(fd, isTTY) {
    super({ highWaterMark: 65536 });
    this.fd = fd;
    this.isTTY = !!isTTY;
    this.isRaw = false;
    this._pumping = false;
    this._ended = false;
  }
  _startPump() {
    if (this._pumping || this._ended) return;
    this._pumping = true;
    if (!this._unrefd) ref();
    msg('stdinStart');
  }
  _stopPump() {
    if (!this._pumping) return;
    this._pumping = false;
    if (!this._unrefd) unref();
    msg('stdinStop');
  }
  _read() {
    this._startPump();
  }
  pause() {
    const r = super.pause();
    this._stopPump();
    return r;
  }
  resume() {
    const r = super.resume();
    this._startPump();
    return r;
  }
  _onData(bin) {
    this.push(Buffer.from(bin));
  }
  _onEnd() {
    this._ended = true;
    if (this._pumping) {
      this._pumping = false;
      if (!this._unrefd) unref();
    }
    this.push(null);
  }
  setRawMode(mode) {
    if (this.isTTY) sys('ttyRaw', { fd: 0, raw: !!mode });
    this.isRaw = !!mode;
    return this;
  }
  ref() {
    if (this._unrefd) {
      this._unrefd = false;
      if (this._pumping) ref();
    }
    return this;
  }
  unref() {
    if (!this._unrefd) {
      this._unrefd = true;
      if (this._pumping) unref();
    }
    return this;
  }
  setEncoding(enc) {
    return super.setEncoding(enc);
  }
}

export function setupStdio(init) {
  const isTTY = init.isTTY || [false, false, false];
  const stdout = new WriteStream(1, isTTY[1]);
  const stderr = new WriteStream(2, isTTY[2]);
  let stdin = null;
  const getStdin = () => {
    if (!stdin) stdin = new ReadStream(0, isTTY[0]);
    return stdin;
  };
  Object.defineProperty(process, 'stdout', { configurable: true, enumerable: true, get: () => stdout });
  Object.defineProperty(process, 'stderr', { configurable: true, enumerable: true, get: () => stderr });
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, get: getStdin });
  process.openStdin = () => {
    getStdin().resume();
    return getStdin();
  };
  on('stdin', (_m, bin) => getStdin()._onData(bin));
  on('stdinEnd', () => getStdin()._onEnd());
  on('resize', (m) => {
    for (const s of [stdout, stderr]) {
      if (s.isTTY) {
        s.columns = m.columns;
        s.rows = m.rows;
        s.emit('resize');
      }
    }
  });
  on('signal', (m) => {
    if (process.listenerCount(m.signal) > 0) process.emit(m.signal, m.signal);
    // The last handler went away while the signal was in flight: apply the default action
    // (terminate) like Node would; process.kill() syncs the handler list with the kernel first.
    else if (m.signal !== 'SIGWINCH') process.kill(process.pid, m.signal);
  });
  return { stdout, stderr, getStdin };
}
