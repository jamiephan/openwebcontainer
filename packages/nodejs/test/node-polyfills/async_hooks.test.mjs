import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeAH from 'node:async_hooks';
import ahDefault, * as ah from '../../src/node/async_hooks.js';

// Synchronous semantics are tested against both implementations.
for (const [label, impl] of [
  ['ours', ah],
  ['node', nodeAH],
]) {
  const { AsyncLocalStorage, AsyncResource } = impl;

  test(`[${label}] AsyncLocalStorage run/getStore/nesting`, () => {
    const als = new AsyncLocalStorage();
    assert.equal(als.getStore(), undefined);
    const r = als.run({ id: 1 }, (a, b) => {
      assert.deepEqual(als.getStore(), { id: 1 });
      als.run({ id: 2 }, () => assert.deepEqual(als.getStore(), { id: 2 }));
      assert.deepEqual(als.getStore(), { id: 1 });
      return a + b;
    }, 2, 3);
    assert.equal(r, 5);
    assert.equal(als.getStore(), undefined);
  });

  test(`[${label}] run restores store when callback throws`, () => {
    const als = new AsyncLocalStorage();
    assert.throws(() => als.run(1, () => { throw new Error('x'); }), /x/);
    assert.equal(als.getStore(), undefined);
  });

  test(`[${label}] multiple stores are independent`, () => {
    const a = new AsyncLocalStorage();
    const b = new AsyncLocalStorage();
    a.run('A', () => {
      b.run('B', () => {
        assert.equal(a.getStore(), 'A');
        assert.equal(b.getStore(), 'B');
      });
      assert.equal(b.getStore(), undefined);
    });
  });

  test(`[${label}] exit`, () => {
    const als = new AsyncLocalStorage();
    als.run('s', () => {
      const r = als.exit((x) => {
        assert.equal(als.getStore(), undefined);
        return x;
      }, 9);
      assert.equal(r, 9);
      assert.equal(als.getStore(), 's');
    });
  });

  test(`[${label}] enterWith scoped inside run`, () => {
    const als = new AsyncLocalStorage();
    als.run('outer', () => {
      als.enterWith('entered');
      assert.equal(als.getStore(), 'entered');
    });
    assert.equal(als.getStore(), undefined);
  });

  test(`[${label}] disable`, () => {
    const als = new AsyncLocalStorage();
    als.run('x', () => {
      als.disable();
      assert.equal(als.getStore(), undefined);
    });
    als.run('y', () => assert.equal(als.getStore(), 'y'));
  });

  test(`[${label}] AsyncLocalStorage.bind / snapshot`, () => {
    const als = new AsyncLocalStorage();
    const bound = als.run('captured', () => AsyncLocalStorage.bind(function (x) {
      return [this, x, als.getStore()];
    }));
    assert.deepEqual(bound.call('T', 1), ['T', 1, 'captured']);
    const snap = als.run('snap', () => AsyncLocalStorage.snapshot());
    als.run('other', () => {
      assert.equal(snap(() => als.getStore()), 'snap');
      assert.deepEqual(snap((a, b) => [a, b], 1, 2), [1, 2]);
      assert.equal(als.getStore(), 'other');
    });
  });

  test(`[${label}] AsyncResource`, () => {
    const als = new AsyncLocalStorage();
    const res = als.run('in-resource', () => new AsyncResource('MyRes'));
    assert.equal(typeof res.asyncId(), 'number');
    assert.equal(typeof res.triggerAsyncId(), 'number');
    assert.ok(res.asyncId() > 0);
    const out = res.runInAsyncScope(function (a) {
      return [this, a, als.getStore()];
    }, 'thisArg', 5);
    assert.deepEqual(out, ['thisArg', 5, 'in-resource']);
    assert.equal(als.getStore(), undefined);
    assert.equal(res.emitDestroy(), res);

    const fn = res.bind(function (x, y) {
      return [x, y, als.getStore()];
    });
    assert.equal(fn.length, 2);
    assert.equal(fn.asyncResource, res);
    assert.deepEqual(fn(1, 2), [1, 2, 'in-resource']);

    const sb = als.run('static', () => AsyncResource.bind(() => als.getStore()));
    assert.equal(sb(), 'static');
    assert.ok(sb.asyncResource instanceof AsyncResource);

    assert.throws(() => new AsyncResource(1), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.throws(() => res.bind(1), { code: 'ERR_INVALID_ARG_TYPE' });
  });

  test(`[${label}] ids, createHook, executionAsyncResource`, () => {
    assert.equal(typeof impl.executionAsyncId(), 'number');
    assert.equal(typeof impl.triggerAsyncId(), 'number');
    assert.equal(typeof impl.executionAsyncResource(), 'object');
    const hook = impl.createHook({ init() {} });
    assert.equal(hook.enable(), hook);
    assert.equal(hook.disable(), hook);
    assert.throws(() => impl.createHook({ init: 1 }), { code: 'ERR_ASYNC_CALLBACK' });
    const res = new AsyncResource('X');
    res.runInAsyncScope(() => {
      assert.equal(impl.executionAsyncId(), res.asyncId());
      assert.equal(impl.executionAsyncResource(), res);
    });
  });
}

test('ours: hooks receive init/before/after/destroy', () => {
  const log = [];
  const hook = ah
    .createHook({
      init: (id, type, trigger) => log.push(['init', type, typeof trigger]),
      before: () => log.push(['before']),
      after: () => log.push(['after']),
      destroy: () => log.push(['destroy']),
    })
    .enable();
  const r = new ah.AsyncResource('T1');
  r.runInAsyncScope(() => log.push(['run']));
  r.emitDestroy();
  hook.disable();
  new ah.AsyncResource('T2');
  assert.deepEqual(log, [['init', 'T1', 'number'], ['before'], ['run'], ['after'], ['destroy']]);
});

test('ours: default export has all members', () => {
  for (const k of [
    'AsyncLocalStorage',
    'AsyncResource',
    'createHook',
    'executionAsyncId',
    'triggerAsyncId',
    'executionAsyncResource',
    'asyncWrapProviders',
  ]) {
    assert.ok(ahDefault[k] !== undefined, k);
    assert.equal(ahDefault[k], ah[k]);
  }
  assert.equal(ah.asyncWrapProviders.PROMISE, nodeAH.asyncWrapProviders.PROMISE);
});
