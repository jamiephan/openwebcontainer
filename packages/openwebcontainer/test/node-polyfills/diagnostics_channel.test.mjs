import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeDc from 'node:diagnostics_channel';
import { AsyncLocalStorage as NodeALS } from 'node:async_hooks';
import dcDefault, * as dc from '../../src/node/diagnostics_channel.js';
import { AsyncLocalStorage } from '../../src/node/async_hooks.js';

let n = 0;
const uniq = (p) => `${p}-${process.pid}-${++n}`;

for (const [label, impl, ALS] of [
  ['ours', dc, AsyncLocalStorage],
  ['node', nodeDc, NodeALS],
]) {
  test(`[${label}] channel caching, subscribe/publish/unsubscribe`, () => {
    const name = uniq('c');
    const ch = impl.channel(name);
    assert.equal(impl.channel(name), ch);
    assert.equal(ch.name, name);
    assert.equal(ch.hasSubscribers, false);
    assert.equal(impl.hasSubscribers(name), false);
    const seen = [];
    const fn = (msg, chName) => seen.push([msg, chName]);
    ch.subscribe(fn);
    assert.equal(ch.hasSubscribers, true);
    assert.equal(impl.hasSubscribers(name), true);
    ch.publish({ a: 1 });
    assert.deepEqual(seen, [[{ a: 1 }, name]]);
    assert.equal(ch.unsubscribe(fn), true);
    assert.equal(ch.unsubscribe(fn), false);
    assert.equal(ch.hasSubscribers, false);
    ch.publish('ignored');
    assert.equal(seen.length, 1);

    // module-level helpers
    impl.subscribe(name, fn);
    impl.channel(name).publish(2);
    assert.equal(impl.unsubscribe(name, fn), true);
    assert.deepEqual(seen[1], [2, name]);
  });

  test(`[${label}] symbol channel names and invalid names`, () => {
    const s = Symbol('x');
    assert.equal(impl.channel(s), impl.channel(s));
    assert.throws(() => impl.channel(1), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.throws(() => impl.channel(uniq('v')).subscribe(1), { code: 'ERR_INVALID_ARG_TYPE' });
  });

  test(`[${label}] unsubscribe during publish does not skip`, () => {
    const ch = impl.channel(uniq('u'));
    const calls = [];
    const a = () => {
      calls.push('a');
      ch.unsubscribe(a);
    };
    const b = () => calls.push('b');
    ch.subscribe(a);
    ch.subscribe(b);
    ch.publish(1);
    ch.publish(2);
    assert.deepEqual(calls, ['a', 'b', 'b']);
  });

  test(`[${label}] bindStore / runStores`, () => {
    const ch = impl.channel(uniq('s'));
    const store = new ALS();
    ch.bindStore(store, (data) => ({ wrapped: data }));
    assert.equal(ch.hasSubscribers, true);
    const seen = [];
    ch.subscribe((m) => seen.push([m, store.getStore()]));
    const result = ch.runStores(5, function (x, y) {
      return [this, x, y, store.getStore()];
    }, 'self', 1, 2);
    assert.deepEqual(result, ['self', 1, 2, { wrapped: 5 }]);
    assert.deepEqual(seen, [[5, { wrapped: 5 }]]);
    assert.equal(store.getStore(), undefined);
    assert.equal(ch.unbindStore(store), true);
    assert.equal(ch.unbindStore(store), false);
  });

  test(`[${label}] tracingChannel traceSync`, () => {
    const name = uniq('t');
    const tc = impl.tracingChannel(name);
    assert.equal(tc.start.name, `tracing:${name}:start`);
    assert.equal(tc.asyncEnd.name, `tracing:${name}:asyncEnd`);
    assert.equal(tc.hasSubscribers, false);
    // no subscribers: just calls through
    assert.equal(tc.traceSync((a) => a + 1, {}, null, 1), 2);
    const events = [];
    const handlers = {
      start: (c) => events.push(['start', { ...c }]),
      end: (c) => events.push(['end', { ...c }]),
      asyncStart: (c) => events.push(['asyncStart', { ...c }]),
      asyncEnd: (c) => events.push(['asyncEnd', { ...c }]),
      error: (c) => events.push(['error', c.error.message]),
    };
    tc.subscribe(handlers);
    assert.equal(tc.hasSubscribers, true);
    const ctx = { id: 1 };
    assert.equal(tc.traceSync(function (a) { return [this, a]; }, ctx, 'T', 7).join(), 'T,7');
    assert.deepEqual(events, [
      ['start', { id: 1 }],
      ['end', { id: 1, result: ['T', 7] }],
    ]);
    events.length = 0;
    assert.throws(() => tc.traceSync(() => { throw new Error('boom'); }, {}), /boom/);
    assert.deepEqual(events.map((e) => e[0]), ['start', 'error', 'end']);
    assert.equal(tc.unsubscribe(handlers), true);
    assert.equal(tc.hasSubscribers, false);
  });

  test(`[${label}] tracingChannel tracePromise / traceCallback`, async () => {
    const tc = impl.tracingChannel(uniq('p'));
    const events = [];
    tc.subscribe({
      start: () => events.push('start'),
      end: () => events.push('end'),
      asyncStart: () => events.push('asyncStart'),
      asyncEnd: () => events.push('asyncEnd'),
      error: () => events.push('error'),
    });
    const ctx = {};
    assert.equal(await tc.tracePromise(async (x) => x * 2, ctx, null, 21), 42);
    assert.equal(ctx.result, 42);
    assert.deepEqual(events, ['start', 'end', 'asyncStart', 'asyncEnd']);
    events.length = 0;
    await assert.rejects(tc.tracePromise(async () => { throw new Error('no'); }), /no/);
    assert.deepEqual(events, ['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
    events.length = 0;

    const cbCtx = {};
    await new Promise((resolve) => {
      tc.traceCallback(
        (a, cb) => setTimeout(() => cb(null, a + 1), 1),
        -1,
        cbCtx,
        null,
        1,
        (err, res) => {
          events.push(`cb:${err}:${res}`);
          resolve();
        },
      );
    });
    assert.equal(cbCtx.result, 2);
    assert.deepEqual(events, ['start', 'end', 'asyncStart', 'cb:null:2', 'asyncEnd']);
    assert.throws(() => tc.traceCallback(() => {}, 0, {}, null, 'notfn'), { code: 'ERR_INVALID_ARG_TYPE' });
  });

  test(`[${label}] tracingChannel from channel object`, () => {
    const base = uniq('o');
    const chans = {
      start: impl.channel(`${base}:s`),
      end: impl.channel(`${base}:e`),
      asyncStart: impl.channel(`${base}:as`),
      asyncEnd: impl.channel(`${base}:ae`),
      error: impl.channel(`${base}:er`),
    };
    const tc = impl.tracingChannel(chans);
    assert.equal(tc.start, chans.start);
    assert.throws(() => impl.tracingChannel({ start: 1 }), { code: 'ERR_INVALID_ARG_TYPE' });
  });
}

test('default export has all members', () => {
  for (const k of ['channel', 'hasSubscribers', 'subscribe', 'unsubscribe', 'tracingChannel', 'Channel']) {
    assert.equal(typeof dcDefault[k], 'function', k);
    assert.equal(dcDefault[k], dc[k]);
  }
  assert.ok(dc.channel(uniq('i')) instanceof dc.Channel);
});

test('subscriber errors are reported asynchronously, not thrown', () => {
  const ch = dc.channel(uniq('e'));
  const seen = [];
  ch.subscribe(() => {
    throw new Error('sub fail');
  });
  ch.subscribe((m) => seen.push(m));
  const origNextTick = process.nextTick;
  const deferred = [];
  process.nextTick = (fn) => deferred.push(fn);
  try {
    ch.publish('x');
  } finally {
    process.nextTick = origNextTick;
  }
  assert.deepEqual(seen, ['x']);
  assert.equal(deferred.length, 1);
  assert.throws(() => deferred[0](), /sub fail/);
});
