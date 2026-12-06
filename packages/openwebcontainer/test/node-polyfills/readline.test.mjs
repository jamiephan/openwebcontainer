import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeReadline from 'node:readline';
import nodeReadlinePromises from 'node:readline/promises';
import { EventEmitter as NodeEE } from 'node:events';
import myReadline, * as myNS from '../../src/node/readline.js';
import myReadlinePromises from '../../src/node/readline-promises.js';
import MyEE from '../../src/node/events.js';
import { Writable } from 'node:stream';

const impls = {
  node: { rl: nodeReadline, rlp: nodeReadlinePromises, EE: NodeEE },
  mine: { rl: myReadline, rlp: myReadlinePromises, EE: MyEE },
};

async function same(name, scenario) {
  await test(name, async () => {
    const a = await scenario(impls.node);
    const b = await scenario(impls.mine);
    assert.deepEqual(b, a);
  });
}

function makeInput(EE, extra = {}) {
  const input = new EE();
  input.log = [];
  input.pause = () => { input.log.push('in:pause'); return input; };
  input.resume = () => { input.log.push('in:resume'); return input; };
  Object.assign(input, extra);
  return input;
}

function makeOutput(EE, isTTY = false) {
  const out = new EE();
  out.data = [];
  out.isTTY = isTTY;
  out.columns = 80;
  out.rows = 24;
  out.write = (s, cb) => { out.data.push(String(s)); if (typeof cb === 'function') cb(); return true; };
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

await test('module shape', () => {
  for (const k of Object.keys(nodeReadline)) {
    assert.ok(k in myReadline, `default.${k}`);
    assert.ok(k in myNS, `named ${k}`);
  }
  for (const k of Object.keys(nodeReadlinePromises)) {
    assert.ok(k in myReadlinePromises, `promises.${k}`);
  }
  assert.equal(myReadline.promises, myReadlinePromises);
  assert.equal(typeof myReadline.Interface.prototype.question, 'function');
  // callable without new, like Node
  const input = makeInput(MyEE);
  const rl = myReadline.Interface({ input });
  assert.ok(rl instanceof myReadline.Interface);
  assert.ok(rl instanceof MyEE);
  rl.close();
});

const chunkCases = [
  ['a\nb\nc\n'],
  ['a\nb\nc'],
  ['a\r\nb\r\nc\r\n'],
  ['a\rb\rc'],
  ['line1\r', '\nline2\n'],
  ['par', 'tial', '\n', 'next', '\nend'],
  ['\n\n\n'],
  ['', 'x', ''],
  ['mixed\n\r\n\r\rend'],
  ['unicode: héllo wörld ✓ 😀\n', '中文\n'],
  [new Uint8Array([0x68, 0xc3]), new Uint8Array([0xa9, 0x0a, 0xf0, 0x9f]), new Uint8Array([0x98, 0x80, 0x0a])],
];

for (const chunks of chunkCases) {
  await same(`non-terminal line splitting ${JSON.stringify(chunks.map(String))}`, async ({ rl, EE }) => {
    const log = [];
    const input = makeInput(EE);
    const r = rl.createInterface({ input, crlfDelay: Infinity });
    r.on('line', (l) => log.push(['line', l]));
    r.on('close', () => log.push('close'));
    r.on('pause', () => log.push('pause'));
    r.on('resume', () => log.push('resume'));
    for (const c of chunks) {
      // Node requires Buffers for binary data in its StringDecoder.
      input.emit('data', c instanceof Uint8Array ? Buffer.from(c) : c);
    }
    input.emit('end');
    log.push(input.log, r.terminal, r.line);
    return log;
  });
}

await same('close(), pause/resume events, write after close', ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE);
  const output = makeOutput(EE);
  const r = rl.createInterface({ input, output });
  r.on('pause', () => log.push('pause'));
  r.on('resume', () => log.push('resume'));
  r.on('close', () => log.push('close'));
  r.pause(); r.pause(); r.resume(); r.resume();
  r.close(); r.close();
  try { r.write('x'); } catch (e) { log.push(e.code); }
  try { r.question('q?', () => {}); } catch (e) { log.push(e.code); }
  log.push(input.log, input.listenerCount('data'), input.listenerCount('end'), output.data);
  return log;
});

await same('prompt / setPrompt / getPrompt / question (non-terminal)', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE);
  const output = makeOutput(EE);
  const r = rl.createInterface({ input, output, prompt: '$ ' });
  log.push(r.getPrompt());
  r.prompt();
  r.setPrompt('>> ');
  r.prompt();
  r.on('line', (l) => log.push(['line', l]));
  r.question('Name? ', (a) => log.push(['answer', a, r.getPrompt()]));
  input.emit('data', 'bob\nnext\n');
  const ac = new AbortController();
  r.question('Cancel? ', { signal: ac.signal }, (a) => log.push(['never', a]));
  ac.abort();
  input.emit('data', 'after\n');
  log.push(output.data);
  r.close();
  return log;
});

await same('async iterator (iteration started before data)', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE);
  const r = rl.createInterface({ input });
  setTimeout(() => {
    input.emit('data', 'one\ntwo\r\nthree');
    input.emit('data', '\nfour');
    input.emit('end');
  }, 1);
  for await (const line of r) log.push(line);
  log.push('done');
  return log;
});

await same('async iterator break does not close', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE);
  const r = rl.createInterface({ input });
  r.on('close', () => log.push('close'));
  setTimeout(() => input.emit('data', 'x\ny\n'), 1);
  for await (const line of r) { log.push(line); break; }
  log.push('after');
  r.close();
  return log;
});

await test('async iterator buffers lines that arrive before iteration (extension)', async () => {
  const input = makeInput(MyEE);
  const r = myReadline.createInterface({ input });
  input.emit('data', 'a\nb\n');
  await tick();
  input.emit('data', 'c\n');
  input.emit('end');
  const lines = [];
  for await (const l of r) lines.push(l);
  assert.deepEqual(lines, ['a', 'b', 'c']);
});

await test('async iterator: lines consumed by listeners are not re-buffered', async () => {
  const input = makeInput(MyEE);
  const r = myReadline.createInterface({ input });
  const seen = [];
  const f = (l) => seen.push(l);
  r.on('line', f);
  input.emit('data', 'a\n');
  r.off('line', f);
  input.emit('data', 'b\n');
  input.emit('end');
  const lines = [];
  for await (const l of r) lines.push(l);
  assert.deepEqual(seen, ['a']);
  assert.deepEqual(lines, ['b']);
});

await same('readline/promises question', async ({ rlp, EE }) => {
  const log = [];
  const input = makeInput(EE);
  const output = makeOutput(EE);
  const r = rlp.createInterface({ input, output });
  setTimeout(() => input.emit('data', '42\n'), 1);
  log.push(await r.question('Age? '));
  const ac = new AbortController();
  const p = r.question('Q2? ', { signal: ac.signal });
  ac.abort();
  try { await p; } catch (e) { log.push(e.name, e.code); }
  try { await r.question('Q3? ', { signal: AbortSignal.abort() }); } catch (e) { log.push(e.name); }
  log.push(output.data);
  r.close();
  return log;
});

await same('readline/promises Readline class', async ({ rlp, EE }) => {
  const out = new Writable({ write(chunk, enc, cb) { out.data.push(String(chunk)); cb(); } });
  out.data = [];
  const w = new rlp.Readline(out);
  w.cursorTo(3).moveCursor(-1, 2).clearLine(0).clearLine(-1).clearLine(1).clearScreenDown().cursorTo(1, 2);
  const before = [...out.data];
  await w.commit();
  w.moveCursor(5, 0);
  w.rollback();
  await w.commit();
  return [before, out.data];
});

await same('cursor helpers', ({ rl, EE }) => {
  const out = makeOutput(EE);
  const log = [];
  log.push(rl.cursorTo(out, 5));
  rl.cursorTo(out, 2, 3);
  rl.cursorTo(out, 0);
  rl.moveCursor(out, 3, 0);
  rl.moveCursor(out, -3, -2);
  rl.moveCursor(out, 0, 4);
  rl.moveCursor(out, 0, 0);
  rl.clearLine(out, -1);
  rl.clearLine(out, 1);
  rl.clearLine(out, 0);
  rl.clearScreenDown(out);
  log.push(rl.cursorTo(null, 1), rl.moveCursor(undefined, 1, 1), rl.clearLine(null, 0),
    rl.clearScreenDown(null));
  try { rl.cursorTo(out, NaN); } catch (e) { log.push(e.code); }
  try { rl.cursorTo(out, undefined, 3); } catch (e) { log.push(e.code); }
  log.push(out.data);
  return log;
});

// ---------------------------------------------------------------------------
// emitKeypressEvents
// ---------------------------------------------------------------------------

const keySequences = [
  'a', 'A', 'z', '0', '9', ' ', '.', '/', '~', 'é', '😀', '中',
  '\r', '\n', '\t', '\b', '\x7f', '\x1b\x1b',
  '\x01', '\x03', '\x04', '\x05', '\x0b', '\x15', '\x17', '\x1a',
  '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b[E', '\x1b[F', '\x1b[H',
  '\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD', '\x1bOH', '\x1bOF',
  '\x1b[1~', '\x1b[2~', '\x1b[3~', '\x1b[4~', '\x1b[5~', '\x1b[6~', '\x1b[7~', '\x1b[8~',
  '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS',
  '\x1b[11~', '\x1b[12~', '\x1b[15~', '\x1b[17~', '\x1b[24~',
  '\x1b[1;5A', '\x1b[1;5C', '\x1b[1;5D', '\x1b[1;2A', '\x1b[1;3B', '\x1b[1;5H',
  '\x1b[3;5~', '\x1b[3;2~', '\x1b[5;5~',
  '\x1b[200~', '\x1b[201~', '\x1b[Z', '\x1b[[A', '\x1b[[5~',
  '\x1b[a', '\x1b[2$', '\x1bOa', '\x1b[2^',
  '\x1bb', '\x1bf', '\x1bd', '\x1bB', '\x1b\x7f', '\x1b\r', '\x1b ',
  'hello', 'ab\x1b[Dc', '\x1b[A\x1b[B', 'x\ry\nz', '\x1b[99X',
];

async function collectKeys(rl, EE, chunks) {
  const s = new EE();
  const log = [];
  rl.emitKeypressEvents(s);
  s.on('keypress', (str, key) => log.push([str, key && { ...key }]));
  for (const c of chunks) s.emit('data', c);
  return log;
}

for (const seq of keySequences) {
  await same(`keypress ${JSON.stringify(seq)}`, ({ rl, EE }) => collectKeys(rl, EE, [seq]));
}

await same('keypress: escape sequence split across chunks', ({ rl, EE }) =>
  collectKeys(rl, EE, ['\x1b[', '1;5', 'C', 'q']));

await same('keypress: utf8 buffers split', ({ rl, EE }) =>
  collectKeys(rl, EE, [Buffer.from([0xe4, 0xb8]), Buffer.from([0xad, 0x61])]));

await same('keypress: lone escape after timeout', async ({ rl, EE }) => {
  const s = new EE();
  const log = [];
  rl.emitKeypressEvents(s, { escapeCodeTimeout: 5 });
  s.on('keypress', (str, key) => log.push([str, { ...key }]));
  s.emit('data', '\x1b');
  await new Promise((r) => setTimeout(r, 30));
  s.emit('data', 'a');
  return log;
});

await same('emitKeypressEvents only attaches data listener when keypress listened', ({ rl, EE }) => {
  const s = new EE();
  rl.emitKeypressEvents(s);
  const before = s.listenerCount('data');
  s.on('keypress', () => {});
  rl.emitKeypressEvents(s); // idempotent
  return [before, s.listenerCount('data')];
});

// ---------------------------------------------------------------------------
// Terminal mode: line editing, echo, history, signals
// ---------------------------------------------------------------------------

async function terminalSession({ rl, EE }, keys, opts = {}) {
  const log = [];
  const input = makeInput(EE, {
    isTTY: true,
    isRaw: false,
    setRawMode(m) { this.isRaw = m; log.push(['raw', m]); return this; },
  });
  const output = makeOutput(EE, true);
  const r = rl.createInterface({ input, output, ...opts });
  r.on('line', (l) => log.push(['line', l, r.line, r.cursor]));
  r.on('close', () => log.push('close'));
  r.on('history', (h) => log.push(['history', [...h]]));
  if (opts.sigint) r.on('SIGINT', () => log.push('SIGINT'));
  if (opts.doPrompt !== false) r.prompt();
  for (const k of keys) {
    if (k === 'TICK') { await tick(); continue; }
    input.emit('data', k);
  }
  await tick();
  log.push(['state', r.line, r.cursor, r.terminal, r.closed ?? 'n/a']);
  log.push(output.data.join(''));
  if (!r.closed) r.close();
  return log;
}

const terminalCases = [
  ['typing + enter', ['h', 'e', 'l', 'l', 'o', '\r']],
  ['chunked typing', ['hello world', '\r']],
  ['backspace', ['abc', '\x7f', '\x7f', 'X', '\r']],
  ['ctrl+h', ['abc', '\x08', '\r']],
  ['left/right insert', ['abcd', '\x1b[D', '\x1b[D', 'X', '\x1b[C', 'Y', '\r']],
  ['home/end', ['middle', '\x1b[H', '<', '\x1b[F', '>', '\r']],
  ['ctrl+a/ctrl+e/ctrl+b/ctrl+f', ['bcd', '\x01', 'a', '\x05', 'e', '\x02', '\x06', '\r']],
  ['delete key', ['abcd', '\x1b[H', '\x1b[3~', '\r']],
  ['ctrl+u', ['abc def', '\x1b[D', '\x1b[D', '\x15', '\r']],
  ['ctrl+k', ['abc def', '\x1b[D', '\x1b[D', '\x0b', '\r']],
  ['ctrl+w', ['foo bar baz', '\x17', '\r']],
  ['meta word moves', ['foo bar baz', '\x1bb', '\x1bb', '_', '\x1bf', '!', '\r']],
  ['ctrl+left/right', ['foo bar', '\x1b[1;5D', '#', '\x1b[1;5C', '$', '\r']],
  ['history up/down', ['first', '\r', 'second', '\r', '\x1b[A', '\x1b[A', '\x1b[B', '\r']],
  ['history substring search', ['apple', '\r', 'banana', '\r', 'avocado', '\r', 'a', '\x1b[A', '\x1b[A', '\r']],
  ['history ctrl+p / ctrl+n', ['one', '\r', 'two', '\r', '\x10', '\x10', '\x0e', '\r']],
  ['empty lines not in history', ['\r', '   ', '\r', 'x', '\r']],
  ['ctrl+d on empty closes', ['\x04']],
  ['ctrl+d with text deletes right', ['ab', '\x1b[D', '\x04', '\r']],
  ['ctrl+c no listener closes', ['abc', '\x03']],
  ['crlf as one key', ['abc\r\n', 'def\r\n']],
  ['paste multi-line in one chunk', ['l1\nl2\nl3']],
  ['escape is ignored', ['a', '\x1b\x1b', 'b', '\r']],
  ['tab without completer inserts tab', ['a\tb', '\r']],
  ['unicode editing', ['h😀é', '\x7f', '\x7f', '中', '\x1b[D', 'x', '\r']],
  ['long line wraps', ['x'.repeat(100), '\x1b[H', 'y', '\r']],
  ['ctrl+l clears screen', ['abc', '\x0c', '\r']],
  ['undo / redo', ['abc', '\x7f', '\x7f', '\x1f', '\x1f', '\x1e', '\r']],
  ['kill ring yank', ['hello world', '\x17', '\x19', '\x19', '\r']],
];

for (const [name, keys] of terminalCases) {
  await same(`terminal: ${name}`, (impl) => terminalSession(impl, keys));
}

// Node 22 appends multi-char chunks at the end of the line even when the
// cursor is mid-line (a bug); we insert at the cursor instead.
await test('terminal: paste mid-line inserts at cursor (intentional deviation)', async () => {
  const log = await terminalSession(impls.mine, ['ad', '\x1b[D', 'bc', '\r']);
  assert.deepEqual(log.find((e) => e[0] === 'line'), ['line', 'abcd', '', 0]);
});

await same('terminal: ctrl+c with SIGINT listener', (impl) =>
  terminalSession(impl, ['abc', '\x03', 'd', '\r'], { sigint: true }));

await same('terminal: historySize + removeHistoryDuplicates', (impl) =>
  terminalSession(impl, ['a', '\r', 'b', '\r', 'a', '\r', 'c', '\r', '\x1b[A', '\x1b[A', '\x1b[A', '\x1b[A', '\r'],
    { historySize: 3, removeHistoryDuplicates: true }));

await same('terminal: initial history option', (impl) =>
  terminalSession(impl, ['\x1b[A', '\r'], { history: ['old2', 'old1'] }));

await same('terminal: promises question rejected by ctrl+c', async ({ rlp, EE }) => {
  const log = [];
  const input = makeInput(EE, { isTTY: true, setRawMode() {} });
  const output = makeOutput(EE, true);
  const r = rlp.createInterface({ input, output });
  r.on('close', () => log.push('close'));
  const p = r.question('Q? ');
  input.emit('data', 'x');
  input.emit('data', '\x03');
  try { await p; } catch (e) { log.push(e.name, e.message); }
  try { await r.question('again'); } catch (e) { log.push(e.code); }
  return log;
});

await same('terminal: question', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE, { isTTY: true, setRawMode() {} });
  const output = makeOutput(EE, true);
  const r = rl.createInterface({ input, output });
  r.question('What? ', (a) => log.push(['answer', a, r.getPrompt()]));
  input.emit('data', 'yes');
  input.emit('data', '\r');
  log.push(output.data.join(''));
  r.close();
  return log;
});

await same('terminal: write() treated as typed input', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE, { isTTY: true, setRawMode() {} });
  const output = makeOutput(EE, true);
  const r = rl.createInterface({ input, output, terminal: true });
  r.on('line', (l) => log.push(l));
  r.write('abc');
  r.write(null, { ctrl: true, name: 'a' });
  r.write('>');
  r.write('\n');
  r.write('multi\nline\n');
  log.push(output.data.join(''));
  r.close();
  return log;
});

await same('terminal: input end emits partial line', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE, { isTTY: true, setRawMode() {} });
  const output = makeOutput(EE, true);
  const r = rl.createInterface({ input, output });
  r.on('line', (l) => log.push(['line', l]));
  r.on('close', () => log.push('close'));
  input.emit('data', 'partial');
  input.emit('end');
  return log;
});

await same('terminal: tab completion (sync)', async (impl) => {
  const completer = (line) => {
    const hits = ['help', 'hello', 'exit', 'history'].filter((c) => c.startsWith(line));
    return [hits.length ? hits : [], line];
  };
  return terminalSession(impl, ['e', '\t', 'TICK', '\r', 'h', '\t', 'TICK', '\t', 'TICK', 'e', '\t', 'TICK', '\t', 'TICK', '\r'],
    { completer });
});

await same('terminal: tab completion (callback)', async (impl) => {
  const completer = (line, cb) => {
    setTimeout(() => cb(null, [['foobar', 'foobaz'], line]), 1);
  };
  return terminalSession(impl, ['f', '\t', 'TICK', 'TICK', 'TICK', '\r'], { completer });
});

await same('terminal: setRawMode toggled on create/close', async ({ rl, EE }) => {
  const log = [];
  const input = makeInput(EE, { isTTY: true, setRawMode(m) { log.push(m); } });
  const output = makeOutput(EE, true);
  const r = rl.createInterface({ input, output });
  log.push(r.terminal);
  r.close();
  log.push(input.listenerCount('keypress'), input.listenerCount('end'));
  // terminal:false explicit even with a TTY output
  const r2 = rl.createInterface({ input: makeInput(EE), output, terminal: false });
  log.push(r2.terminal);
  r2.close();
  return log;
});

await same('positional args (input, output, completer, terminal)', async ({ rl, EE }) => {
  const input = makeInput(EE);
  const output = makeOutput(EE);
  const r = rl.createInterface(input, output, undefined, false);
  const log = [r.terminal, r.input === input, r.output === output];
  r.on('line', (l) => log.push(l));
  input.emit('data', 'pos\n');
  r.close();
  return log;
});

await same('signal option closes interface', async ({ rl, EE }) => {
  const log = [];
  const ac = new AbortController();
  const r = rl.createInterface({ input: makeInput(EE), signal: ac.signal });
  r.on('close', () => log.push('close'));
  ac.abort();
  await tick();
  return log;
});

await same('getCursorPos', ({ rl, EE }) => {
  const input = makeInput(EE, { isTTY: true, setRawMode() {} });
  const output = makeOutput(EE, true);
  output.columns = 10;
  const r = rl.createInterface({ input, output, prompt: '> ' });
  input.emit('data', 'abcdefghijklmno');
  const a = r.getCursorPos();
  input.emit('data', '\x1b[H');
  const b = r.getCursorPos();
  r.close();
  return [a, b];
});
