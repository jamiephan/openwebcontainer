import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeEventsNS from 'node:events';
import nodeUtil from 'node:util';
import MyEE, * as myNS from '../../src/node/events.js';

const NodeEE = nodeEventsNS.default;

// Run `scenario(EE)` against both implementations and compare the logs.
async function same(name, scenario) {
  await test(name, async () => {
    const a = await scenario(NodeEE);
    const b = await scenario(MyEE);
    assert.deepEqual(b, a);
  });
}

function errInfo(e) {
  return { name: e?.name, message: e?.message, code: e?.code, ctor: e?.constructor?.name };
}

await test('module shape', () => {
  for (const k of ['EventEmitter', 'once', 'on', 'getEventListeners', 'setMaxListeners',
    'listenerCount', 'errorMonitor', 'captureRejectionSymbol', 'captureRejections',
    'defaultMaxListeners', 'EventEmitterAsyncResource', 'addAbortListener', 'usingDomains',
    'getMaxListeners']) {
    assert.ok(k in MyEE, `default.${k}`);
    assert.ok(k in myNS, `named ${k}`);
    assert.equal(typeof MyEE[k], typeof NodeEE[k], k);
  }
  assert.equal(MyEE.EventEmitter, MyEE);
  assert.equal(myNS.EventEmitter, MyEE);
  assert.equal(MyEE.captureRejectionSymbol, Symbol.for('nodejs.rejection'));
  assert.equal(String(MyEE.errorMonitor), String(NodeEE.errorMonitor));
  for (const k of Object.getOwnPropertyNames(NodeEE.prototype)) {
    assert.equal(typeof MyEE.prototype[k], typeof NodeEE.prototype[k], `prototype.${k}`);
  }
});

await test('inspect of a fresh emitter matches Node', () => {
  assert.equal(nodeUtil.inspect(new MyEE()), nodeUtil.inspect(new NodeEE()));
  const a = new NodeEE(); a.on('x', function f() {});
  const b = new MyEE(); b.on('x', function f() {});
  assert.equal(nodeUtil.inspect(b), nodeUtil.inspect(a));
});

await same('basic on/emit/order/args/this', (EE) => {
  const log = [];
  const e = new EE();
  e.on('a', function(...args) { log.push(['1', this === e, args]); });
  e.prependListener('a', (...args) => log.push(['0', args]));
  e.on('a', () => log.push('2'));
  log.push(e.emit('a', 1, 2, 3));
  log.push(e.emit('nothing'));
  log.push(e.listenerCount('a'), e.eventNames());
  return log;
});

await same('once / prependOnceListener / rawListeners', (EE) => {
  const log = [];
  const e = new EE();
  const f = (x) => log.push(['once', x]);
  e.once('a', f);
  e.prependOnceListener('a', (x) => log.push(['ponce', x]));
  log.push(e.listeners('a').length, e.listeners('a')[1] === f, e.rawListeners('a')[1] === f,
    e.rawListeners('a')[1].listener === f);
  e.emit('a', 1);
  e.emit('a', 2);
  log.push(e.listenerCount('a'));
  // remove once listener by original reference
  e.once('b', f);
  e.removeListener('b', f);
  log.push(e.emit('b'));
  return log;
});

await same('newListener/removeListener events', (EE) => {
  const log = [];
  const e = new EE();
  e.on('newListener', (ev, fn) => log.push(['new', String(ev), typeof fn]));
  e.on('removeListener', (ev, fn) => log.push(['rem', String(ev), fn.name]));
  function a() {}
  function b() {}
  e.on('x', a);
  e.once('x', b);
  e.on(Symbol.for('s'), a);
  e.off('x', b);
  e.removeListener('x', a);
  e.on('y', a); e.on('y', b);
  e.removeAllListeners('y');
  e.on('z', a);
  e.removeAllListeners();
  log.push(e.eventNames().map(String));
  return log;
});

await same('newListener fires before adding', (EE) => {
  const log = [];
  const e = new EE();
  let added = false;
  e.on('newListener', (ev) => {
    if (ev === 'foo' && !added) { added = true; e.on('foo', () => log.push('B')); }
  });
  e.once('newListener', () => {});
  e.on('foo', () => log.push('A'));
  e.emit('foo');
  return log;
});

await same('removing during emit does not affect current emit', (EE) => {
  const log = [];
  const e = new EE();
  const b = () => log.push('b');
  e.on('x', () => { log.push('a'); e.removeListener('x', b); });
  e.on('x', b);
  e.emit('x');
  e.emit('x');
  return log;
});

await same('error semantics', (EE) => {
  const log = [];
  const e = new EE();
  try { e.emit('error', new TypeError('boom')); } catch (er) { log.push(errInfo(er)); }
  for (const v of ['str', 42, undefined, null, { a: 1 }, [1, 'x'], Symbol('q'), 10n, -0, true]) {
    try { e.emit('error', v); } catch (er) { log.push(errInfo(er), er.context === v); }
  }
  try { e.emit('error'); } catch (er) { log.push(errInfo(er)); }
  e.on(EE.errorMonitor, (er) => log.push(['monitor', er.message]));
  try { e.emit('error', new Error('m')); } catch (er) { log.push('thrown ' + er.message); }
  e.on('error', (er) => log.push(['handled', er.message]));
  log.push(e.emit('error', new Error('h')));
  return log;
});

await same('invalid listener / setMaxListeners validation', (EE) => {
  const log = [];
  const e = new EE();
  for (const bad of [undefined, null, 1, 'x', {}, [], Symbol('s')]) {
    try { e.on('a', bad); } catch (er) { log.push(errInfo(er)); }
  }
  for (const bad of [-1, NaN, 'x']) {
    try { e.setMaxListeners(bad); } catch (er) { log.push(errInfo(er)); }
  }
  try { EE.defaultMaxListeners = -1; } catch (er) { log.push(errInfo(er)); }
  log.push(e.setMaxListeners(3) === e, e.getMaxListeners());
  log.push(new EE().getMaxListeners(), EE.defaultMaxListeners);
  return log;
});

await same('old-style subclassing with util.inherits + EventEmitter.call', (EE) => {
  const log = [];
  function Sub(name) {
    EE.call(this);
    this.name = name;
  }
  nodeUtil.inherits(Sub, EE);
  Sub.prototype.hello = function() { this.emit('hello', this.name); };
  const s = new Sub('bob');
  s.on('hello', (n) => log.push(n));
  s.hello();
  log.push(s instanceof EE, Sub.super_ === EE, Object.keys(s));
  // Pre-ES6 pattern: object created with Object.create
  const o = Object.create(EE.prototype);
  EE.call(o);
  o.on('x', () => log.push('o'));
  o.emit('x');
  // Emitter without init: methods still work lazily
  function Lazy() {}
  Lazy.prototype = Object.create(EE.prototype);
  const l = new Lazy();
  log.push(l.emit('x'), l.listenerCount('x'));
  l.on('x', () => log.push('lazy'));
  l.emit('x');
  // EventEmitter.init
  const p = {};
  Object.setPrototypeOf(p, EE.prototype);
  EE.init.call(p);
  p.once('y', () => log.push('p'));
  p.emit('y');
  return log;
});

await same('ES class subclassing', (EE) => {
  const log = [];
  class A extends EE {
    constructor() { super({ captureRejections: false }); this.x = 1; }
  }
  const a = new A();
  a.on('q', function() { log.push(this.x); });
  a.emit('q');
  log.push(nodeUtil.inspect(a).replace(/\s+/g, ' '));
  return log;
});

await same('listenerCount with listener arg / static listenerCount', (EE) => {
  const e = new EE();
  const f = () => {};
  e.on('a', f); e.on('a', f); e.once('a', f); e.on('a', () => {});
  return [e.listenerCount('a'), e.listenerCount('a', f), EE.listenerCount(e, 'a'),
    e.listenerCount('none', f)];
});

await same('max listeners warning', async (EE) => {
  const warnings = [];
  const onWarn = (w) => warnings.push({ name: w.name, message: w.message, count: w.count, type: w.type });
  process.on('warning', onWarn);
  const e = new EE();
  e.setMaxListeners(2);
  for (let i = 0; i < 4; i++) e.on('evt', () => {});
  class Foo extends EE {}
  const f = new Foo(); f.setMaxListeners(1);
  f.on('x', () => {}); f.on('x', () => {});
  await new Promise((r) => setTimeout(r, 10));
  process.off('warning', onWarn);
  return warnings;
});

await same('captureRejections', async (EE) => {
  const log = [];
  const e = new EE({ captureRejections: true });
  e.on('x', async () => { throw new Error('async fail'); });
  e.on('error', (er) => log.push(['error', er.message]));
  e.emit('x');
  const e2 = new EE({ captureRejections: true });
  e2.on('y', async () => { throw new Error('r2'); });
  e2[Symbol.for('nodejs.rejection')] = (er, type, ...args) => log.push(['rej', er.message, type, args]);
  e2.emit('y', 1, 2);
  await new Promise((r) => setTimeout(r, 10));
  try { new EE({ captureRejections: 'yes' }); } catch (er) { log.push(errInfo(er)); }
  return log;
});

await same('static once', async (EE) => {
  const log = [];
  const e = new EE();
  setTimeout(() => e.emit('x', 1, 2), 1);
  log.push(await EE.once(e, 'x'));
  setTimeout(() => e.emit('error', new Error('bad')), 1);
  try { await EE.once(e, 'y'); } catch (er) { log.push(errInfo(er)); }
  log.push(e.listenerCount('y'), e.listenerCount('error'));
  // AbortSignal
  const ac = new AbortController();
  const p = EE.once(e, 'z', { signal: ac.signal });
  ac.abort();
  try { await p; } catch (er) { log.push(errInfo(er)); }
  log.push(e.listenerCount('z'), e.listenerCount('error'));
  try { await EE.once(e, 'z', { signal: AbortSignal.abort() }); } catch (er) { log.push(errInfo(er)); }
  // EventTarget
  const et = new EventTarget();
  setTimeout(() => et.dispatchEvent(new Event('ping')), 1);
  const [ev] = await EE.once(et, 'ping');
  log.push(ev.type);
  // once 'error'
  setTimeout(() => e.emit('error', new Error('E')), 1);
  const [er] = await EE.once(e, 'error');
  log.push(er.message);
  return log;
});

await same('static on async iterator', async (EE) => {
  const log = [];
  const e = new EE();
  queueMicrotask(() => {
    e.emit('foo', 'bar');
    e.emit('foo', 42, 43);
    e.emit('foo', 'last');
  });
  for await (const ev of EE.on(e, 'foo')) {
    log.push(ev);
    if (ev[0] === 'last') break;
  }
  log.push(e.listenerCount('foo'), e.listenerCount('error'));
  // error
  const it = EE.on(e, 'foo');
  queueMicrotask(() => { e.emit('foo', 1); e.emit('error', new Error('it-err')); });
  try {
    for await (const ev of it) log.push(ev);
  } catch (er) { log.push(errInfo(er)); }
  // close option
  const it2 = EE.on(e, 'data', { close: ['end'] });
  queueMicrotask(() => { e.emit('data', 'a'); e.emit('data', 'b'); e.emit('end'); });
  for await (const ev of it2) log.push(ev);
  log.push('after close');
  // abort signal
  const ac = new AbortController();
  const it3 = EE.on(e, 'q', { signal: ac.signal });
  setTimeout(() => ac.abort(), 2);
  try { for await (const ev of it3) log.push(ev); } catch (er) { log.push(errInfo(er)); }
  // EventTarget
  const et = new EventTarget();
  const it4 = EE.on(et, 'msg');
  queueMicrotask(() => { et.dispatchEvent(new Event('msg')); });
  const r = await it4.next();
  log.push(r.value[0].type);
  await it4.return();
  log.push((await it4.next()).done);
  return log;
});

await same('getEventListeners / setMaxListeners on targets / addAbortListener', async (EE) => {
  const log = [];
  const e = new EE();
  const f = () => {};
  e.on('a', f);
  log.push(EE.getEventListeners(e, 'a').length);
  EE.setMaxListeners(5, e);
  log.push(e.getMaxListeners(), EE.getMaxListeners(e));
  const ac = new AbortController();
  const d = EE.addAbortListener(ac.signal, () => log.push('aborted'));
  log.push(typeof d[Symbol.dispose]);
  ac.abort();
  const ac2 = new AbortController();
  const d2 = EE.addAbortListener(ac2.signal, () => log.push('never'));
  d2[Symbol.dispose]();
  ac2.abort();
  EE.addAbortListener(AbortSignal.abort(), () => log.push('already'));
  await new Promise((r) => setTimeout(r, 1));
  try { EE.addAbortListener(undefined, f); } catch (er) { log.push(errInfo(er)); }
  return log;
});

await same('EventEmitterAsyncResource', (EE) => {
  const log = [];
  const r = new EE.EventEmitterAsyncResource({ name: 'X' });
  r.on('e', (v) => log.push(v));
  r.emit('e', 5);
  log.push(typeof r.asyncId, typeof r.triggerAsyncId, r.asyncResource.eventEmitter === r,
    r instanceof EE);
  class Mine extends EE.EventEmitterAsyncResource {}
  const m = new Mine();
  log.push(m.asyncResource.type === undefined ? 'n/a' : typeof m.asyncResource);
  return log;
});

await test('removeListener returns this and handles unknown', () => {
  const e = new MyEE();
  assert.equal(e.removeListener('nope', () => {}), e);
  assert.equal(e.removeAllListeners('nope'), e);
  assert.equal(e.on('a', () => {}), e);
});
