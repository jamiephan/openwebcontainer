import { test } from 'node:test';
import nodeAssert from 'node:assert';
import nodeStrict from 'node:assert/strict';
import ourAssert, * as ourNamed from '../../src/node/assert.js';
import ourStrict, * as ourStrictNamed from '../../src/node/assert-strict.js';

process.noDeprecation = true; // assert.fail(a, b) legacy warning noise

function capture(fn) {
  try {
    const r = fn();
    return { threw: false, value: r };
  } catch (e) {
    return { threw: true, error: e };
  }
}

function summarize(res, { skipMessage = false } = {}) {
  if (!res.threw) return { threw: false };
  const e = res.error;
  const out = {
    threw: true,
    ctor: e?.constructor?.name,
    name: e?.name,
    code: e?.code,
  };
  if (!skipMessage) out.message = e?.message;
  if (e?.code === 'ERR_ASSERTION') {
    out.generatedMessage = e.generatedMessage;
    out.operator = e.operator;
    out.actualSame = 'actual' in e;
    out.expectedSame = 'expected' in e;
  }
  return out;
}

class CustomError extends Error {}
const errX = new Error('x');
const sym = Symbol('s');
const circ = { a: 1 };
circ.self = circ;
const objRef = { z: 1 };

// [method, args, opts]
const cases = [
  ['ok', [true]],
  ['ok', [1]],
  ['ok', [], {}],
  ['ok', [0, 'custom msg']],
  ['ok', [false, errX]],
  ['equal', [1, 1]],
  ['equal', [1, '1']],
  ['equal', [1, 2]],
  ['equal', [NaN, NaN]],
  ['equal', [null, undefined]],
  ['equal', [{}, {}]],
  ['equal', ['a', 'b', 'my message']],
  ['equal', [1]],
  ['notEqual', [1, 2]],
  ['notEqual', [1, '1']],
  ['notEqual', [NaN, NaN]],
  ['strictEqual', [1, 1]],
  ['strictEqual', [1, 2]],
  ['strictEqual', ['a', 2]],
  ['strictEqual', [1, '1']],
  ['strictEqual', ['hello world foo', 'hello world bar']],
  ['strictEqual', [0, -0]],
  ['strictEqual', [NaN, NaN]],
  ['strictEqual', [[1], [1]]],
  ['strictEqual', [{ a: 1 }, { a: 2 }]],
  ['strictEqual', [{ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }]],
  ['strictEqual', [null, undefined]],
  ['strictEqual', [sym, Symbol('s')]],
  ['strictEqual', [1n, 2n]],
  ['strictEqual', ['a\nb', 'a\nc']],
  ['strictEqual', [() => {}, () => {}]],
  ['strictEqual', [1, 2, errX]],
  ['notStrictEqual', [1, 2]],
  ['notStrictEqual', [1, 1]],
  ['notStrictEqual', ['long string value', 'long string value']],
  ['notStrictEqual', [objRef, objRef]],
  ['notStrictEqual', [{}, {}]],
  ['deepEqual', [{ a: 1 }, { a: 1 }]],
  ['deepEqual', [{ a: 1 }, { a: '1' }]],
  ['deepEqual', [{ a: 1 }, { a: 2 }]],
  ['deepEqual', [[1, 2, 3], [1, 2, 4]]],
  ['deepEqual', [1, 2]],
  ['deepEqual', [new Date(0), new Date(1)]],
  ['notDeepEqual', [{ a: 1 }, { a: 1 }]],
  ['notDeepEqual', [{ a: 1 }, { a: 2 }]],
  ['notDeepEqual', [[1], ['1']]],
  ['deepStrictEqual', [{ a: 1 }, { a: 1 }]],
  ['deepStrictEqual', [{ a: 1 }, { a: '1' }]],
  ['deepStrictEqual', [{ a: 1 }, { a: 2 }]],
  ['deepStrictEqual', [{ a: 1, b: [1, 2, 3], c: 'x' }, { a: 1, b: [1, 2, 4], c: 'x' }]],
  ['deepStrictEqual', [[1, 2], [1, 2, 3]]],
  ['deepStrictEqual', [1, 2]],
  ['deepStrictEqual', ['a', 'b']],
  ['deepStrictEqual', [new Error('a'), new Error('a')]],
  ['deepStrictEqual', [new Error('a'), new Error('b')]],
  ['deepStrictEqual', [new Map([[1, 2]]), new Map([[1, 3]])]],
  ['deepStrictEqual', [new Set([1, 2]), new Set([1, 3])]],
  ['deepStrictEqual', [circ, circ]],
  ['deepStrictEqual', [{ a: { b: { c: { d: 1 } } } }, { a: { b: { c: { d: 2 } } } }]],
  [
    'deepStrictEqual',
    [
      Array.from({ length: 30 }, (_, i) => i),
      Array.from({ length: 30 }, (_, i) => (i === 15 ? -1 : i)),
    ],
  ],
  ['deepStrictEqual', [[1, 2, 3], [1, 2, 3, 4, 5]]],
  ['deepStrictEqual', [{ a: [1, 2] }, { a: [1, 2] }]],
  ['deepStrictEqual', [[], {}]],
  ['notDeepStrictEqual', [{ a: 1 }, { a: 1 }]],
  ['notDeepStrictEqual', [1, 1]],
  ['notDeepStrictEqual', [{ a: 1 }, { a: '1' }]],
  ['notDeepStrictEqual', ['abcdefgh', 'abcdefgh']],
  ['fail', []],
  ['fail', ['boom']],
  ['fail', [errX]],
  ['fail', [1, 2]],
  ['fail', [1, 2, undefined, '>']],
  ['fail', [1, 2, 'msg']],
  ['ifError', [null]],
  ['ifError', [undefined]],
  ['ifError', [new Error('e')]],
  ['ifError', ['e']],
  ['ifError', [0]],
  ['ifError', [new TypeError('')]],
  ['match', ['abc', /b/]],
  ['match', ['abc', /x/]],
  ['match', [1, /x/]],
  ['match', ['abc', /x/, 'nope']],
  ['match', ['a', 'a']],
  ['doesNotMatch', ['abc', /x/]],
  ['doesNotMatch', ['abc', /b/]],
  ['doesNotMatch', [undefined, /b/]],
  // throws
  ['throws', [() => { throw errX; }]],
  ['throws', [() => {}]],
  ['throws', [() => {}, TypeError]],
  ['throws', [() => {}, TypeError, 'mm']],
  ['throws', [() => {}, 'mm']],
  ['throws', [() => {}, /x/]],
  ['throws', [() => { throw new TypeError('t'); }, TypeError]],
  ['throws', [() => { throw new TypeError('t'); }, Error]],
  ['throws', [() => { throw new Error('x'); }, TypeError]],
  ['throws', [() => { throw new Error('x'); }, CustomError]],
  ['throws', [() => { throw 'str'; }, TypeError]],
  ['throws', [() => { throw new Error('x'); }, /x/]],
  ['throws', [() => { throw new Error('x'); }, /y/]],
  ['throws', [() => { throw new Error('x'); }, /y/, 'custom']],
  ['throws', [() => { throw new Error('x'); }, { message: 'x' }]],
  ['throws', [() => { throw new Error('x'); }, { message: 'y' }]],
  ['throws', [() => { throw new Error('x'); }, { message: /x/ }]],
  ['throws', [() => { throw new Error('x'); }, { message: /y/, name: 'Error' }]],
  ['throws', [() => { throw new Error('x'); }, { name: 'TypeError' }]],
  ['throws', [() => { throw Object.assign(new Error('x'), { code: 'E1' }); }, { code: 'E1' }]],
  ['throws', [() => { throw Object.assign(new Error('x'), { code: 'E1' }); }, { code: 'E2', message: 'x' }]],
  ['throws', [() => { throw Object.assign(new Error('x'), { info: { a: 1 } }); }, { info: { a: 1 } }]],
  ['throws', [() => { throw new Error('x'); }, { message: 'y' }, 'custom']],
  ['throws', [() => { throw new Error('x'); }, new Error('x')]],
  ['throws', [() => { throw new Error('x'); }, new Error('y')]],
  ['throws', [() => { throw new Error('x'); }, {}]],
  ['throws', [() => { throw 1; }, { a: 1 }]],
  ['throws', [() => { throw new Error('x'); }, (e) => e.message === 'x']],
  ['throws', [() => { throw new Error('x'); }, () => false]],
  ['throws', [() => { throw new Error('x'); }, function validate() { return 1; }]],
  ['throws', [() => { throw new Error('x'); }, 'x']],
  ['throws', [() => { throw new Error('x'); }, 'a', 'b']],
  ['throws', [() => { throw new Error('x'); }, 5]],
  ['throws', [1]],
  ['throws', [() => { throw errX; }, errX]],
  ['doesNotThrow', [() => {}]],
  ['doesNotThrow', [() => { throw new Error('x'); }]],
  ['doesNotThrow', [() => { throw new Error('x'); }, 'msg']],
  ['doesNotThrow', [() => { throw new Error('x'); }, TypeError]],
  ['doesNotThrow', [() => { throw new TypeError('x'); }, TypeError]],
  ['doesNotThrow', [() => { throw new TypeError('x'); }, TypeError, 'mm']],
  ['doesNotThrow', [() => { throw new Error('x'); }, /x/]],
  ['doesNotThrow', [() => { throw new Error('x'); }, /y/]],
  ['doesNotThrow', [() => { throw new Error('x'); }, () => true]],
  ['doesNotThrow', [1]],
  ['partialDeepStrictEqual', [{ a: 1, b: 2 }, { a: 1 }]],
  ['partialDeepStrictEqual', [{ a: 1 }, { a: 1, b: 2 }]],
  ['partialDeepStrictEqual', [[1, 2, 3, 4], [2, 4]]],
  ['partialDeepStrictEqual', [[1, 2, 3], [3, 1]]],
  ['partialDeepStrictEqual', [new Set([1, 2, { x: 1 }]), new Set([{ x: 1 }])]],
  ['partialDeepStrictEqual', [new Map([[1, 'a'], [2, 'b']]), new Map([[2, 'b']])]],
  ['partialDeepStrictEqual', [{ a: { b: 1, c: 2 } }, { a: { b: 1 } }]],
  ['partialDeepStrictEqual', [{ a: { b: 1, c: 2 } }, { a: { b: '1' } }]],
];

// Node 22 appends a diff to custom messages for (deep)strictEqual; Node 20
// (our target) uses the custom message verbatim.
function isNode22CustomDiff(method, args) {
  return (method === 'strictEqual' || method === 'deepStrictEqual') && typeof args[2] === 'string';
}

test('assert methods match node:assert (throw behavior, error fields, messages)', () => {
  const mismatches = [];
  for (const [method, args] of cases) {
    const skipMessage = (method === 'ok' && args.length === 1) || (method === 'ok' && args[0] === 0 && args.length === 1);
    const theirs = summarize(capture(() => nodeAssert[method](...args)), { skipMessage });
    const ours = summarize(capture(() => ourAssert[method](...args)), { skipMessage });
    if (isNode22CustomDiff(method, args) && theirs.threw) {
      delete theirs.message;
      delete ours.message;
    }
    try {
      nodeAssert.deepStrictEqual(ours, theirs);
    } catch {
      mismatches.push({ call: `${method}(${args.length} args)`, ours, theirs });
    }
  }
  nodeAssert.deepStrictEqual(mismatches, []);
});

test('error identity: actual/expected/message passthrough', () => {
  const e = capture(() => ourAssert.strictEqual(1, 2)).error;
  nodeAssert.equal(e instanceof ourAssert.AssertionError, true);
  nodeAssert.equal(e instanceof Error, true);
  nodeAssert.equal(e.actual, 1);
  nodeAssert.equal(e.expected, 2);
  nodeAssert.equal(e.operator, 'strictEqual');
  nodeAssert.equal(e.code, 'ERR_ASSERTION');
  nodeAssert.equal(e.name, 'AssertionError');
  nodeAssert.equal(e.generatedMessage, true);
  nodeAssert.deepEqual(Object.keys(e), Object.keys(capture(() => nodeAssert.strictEqual(1, 2)).error));
  nodeAssert.equal(String(e), 'AssertionError [ERR_ASSERTION]: ' + e.message);

  const custom = capture(() => ourAssert.strictEqual(1, 2, 'custom')).error;
  nodeAssert.equal(custom.message, 'custom');
  nodeAssert.equal(custom.generatedMessage, false);

  const err = new RangeError('mine');
  nodeAssert.equal(capture(() => ourAssert.deepStrictEqual(1, 2, err)).error, err);
  nodeAssert.equal(capture(() => ourAssert.ok(false, err)).error, err);
  nodeAssert.equal(capture(() => ourAssert.match('a', /b/, err)).error, err);

  const thrown = new TypeError('t');
  // doesNotThrow rethrows non-matching errors as-is.
  nodeAssert.equal(capture(() => ourAssert.doesNotThrow(() => { throw thrown; }, RangeError)).error, thrown);
  // throws: validation failure for non-Error-class function rethrows? (No: AssertionError)
  const res = capture(() => ourAssert.throws(() => { throw thrown; }, { message: 'nope' })).error;
  nodeAssert.equal(res.actual, thrown);
  nodeAssert.equal(res.operator, 'throws');
});

test('AssertionError constructor', () => {
  for (const opts of [
    { actual: 1, expected: 2, operator: 'strictEqual' },
    { actual: { a: 1 }, expected: { a: 2 }, operator: 'deepStrictEqual' },
    { message: 'hello', actual: 1, expected: 2, operator: 'foo' },
    { actual: 1, expected: 2, operator: '>' },
    { actual: [1, 2], expected: [1, 2], operator: 'notDeepStrictEqual' },
  ]) {
    const a = new ourAssert.AssertionError(opts);
    const b = new nodeAssert.AssertionError(opts);
    for (const k of ['message', 'name', 'code', 'actual', 'expected', 'operator', 'generatedMessage']) {
      nodeAssert.deepStrictEqual(a[k], b[k], `${k} for ${JSON.stringify(opts)}`);
    }
  }
  nodeAssert.throws(() => new ourAssert.AssertionError(), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('rejects / doesNotReject', async () => {
  const pairs = [
    ['rejects', [Promise.reject(new Error('x'))]],
    ['rejects', [() => Promise.reject(new Error('x')), /x/]],
    ['rejects', [async () => { throw new TypeError('x'); }, TypeError]],
    ['rejects', [async () => { throw new TypeError('x'); }, RangeError]],
    ['rejects', [async () => { throw new Error('x'); }, { message: 'y' }]],
    ['rejects', [Promise.resolve(1)]],
    ['rejects', [async () => 1, TypeError, 'mm']],
    ['rejects', [() => 1]],
    ['rejects', [1]],
    ['doesNotReject', [Promise.resolve(1)]],
    ['doesNotReject', [async () => 1]],
    ['doesNotReject', [async () => { throw new Error('x'); }]],
    ['doesNotReject', [async () => { throw new Error('x'); }, 'why']],
    ['doesNotReject', [async () => { throw new Error('x'); }, TypeError]],
  ];
  const mismatches = [];
  for (const [method, mkArgs] of pairs) {
    // Recreate promise-valued args per implementation to avoid sharing state.
    const argsFor = () =>
      mkArgs.map((a) => (a instanceof Promise ? a.then((v) => v, (e) => Promise.reject(e)) : a));
    const settle = async (impl) => {
      try {
        await impl[method](...argsFor());
        return { threw: false };
      } catch (e) {
        return summarize({ threw: true, error: e });
      }
    };
    const [ours, theirs] = [await settle(ourAssert), await settle(nodeAssert)];
    try {
      nodeAssert.deepStrictEqual(ours, theirs);
    } catch {
      mismatches.push({ method, ours, theirs });
    }
  }
  // Silence handled rejections created above.
  nodeAssert.deepStrictEqual(mismatches, []);
  nodeAssert.equal(ourAssert.rejects(Promise.reject(new Error('z'))) instanceof Promise, true);
});

test('module shape: callable, strict identity, named exports', () => {
  nodeAssert.equal(typeof ourAssert, 'function');
  nodeAssert.equal(ourAssert.ok, ourAssert);
  nodeAssert.equal(ourNamed.ok, ourAssert);
  nodeAssert.equal(ourAssert.strict.strict, ourAssert.strict);
  nodeAssert.equal(ourAssert.strict, ourStrict);
  nodeAssert.equal(ourStrict.equal, ourAssert.strictEqual);
  nodeAssert.equal(ourStrict.deepEqual, ourAssert.deepStrictEqual);
  nodeAssert.equal(ourStrict.notEqual, ourAssert.notStrictEqual);
  nodeAssert.equal(ourStrict.notDeepEqual, ourAssert.notDeepStrictEqual);
  nodeAssert.equal(ourStrictNamed.equal, ourAssert.strictEqual);
  nodeAssert.equal(ourStrictNamed.strict, ourStrict);
  nodeAssert.equal(ourStrictNamed.default, ourStrict);
  nodeAssert.throws(() => ourStrict.equal(1, '1'), { code: 'ERR_ASSERTION', operator: 'strictEqual' });
  nodeAssert.throws(() => ourStrict(0), { code: 'ERR_ASSERTION' });
  nodeAssert.doesNotThrow(() => ourAssert.equal(1, '1'));
  for (const k of Object.keys(nodeAssert)) {
    nodeAssert.equal(typeof ourAssert[k], typeof nodeAssert[k], `assert.${k}`);
    nodeAssert.equal(typeof ourStrict[k], typeof nodeStrict[k], `assert.strict.${k}`);
    if (typeof ourAssert[k] === 'function' && k !== 'strict' && k !== 'ok') {
      nodeAssert.equal(ourNamed[k], ourAssert[k], `named export ${k}`);
    }
  }
  nodeAssert.equal(new ourAssert.Assert().equal, ourAssert.Assert.prototype.strictEqual);
  nodeAssert.equal(new ourAssert.Assert({ strict: false }).equal, ourAssert.Assert.prototype.equal);
});

test('CallTracker (internal; removed from assert in Node 26)', () => {
  nodeAssert.equal(ourAssert.CallTracker, undefined);
  const tracker = new ourNamed.CallTracker();
  const fn = tracker.calls((x) => x * 2, 2);
  nodeAssert.equal(fn(2), 4);
  nodeAssert.throws(() => tracker.verify(), { code: 'ERR_ASSERTION' });
  nodeAssert.equal(tracker.report()[0].actual, 1);
  fn(3);
  tracker.verify();
  nodeAssert.equal(tracker.getCalls(fn).length, 2);
  tracker.reset(fn);
  nodeAssert.equal(tracker.getCalls(fn).length, 0);
});
