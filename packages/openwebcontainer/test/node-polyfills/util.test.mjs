// Compares the browser util polyfill against the real node:util.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeUtil from 'node:util';
import { Buffer as NpmBuffer } from 'buffer';
import util, * as named from '../../src/node/util.js';
import utilTypes from '../../src/node/util-types.js';

const { inspect } = util;

class Foo { constructor() { this.a = 1; this.b = 'two'; } }
class Bar extends Foo { constructor() { super(); this.c = [1, 2, 3]; } }
class Empty {}
class WithStatic { static x = 1; }
class CustomInspect { [Symbol.for('nodejs.util.inspect.custom')](depth, opts, insp) { return `Custom<${depth},${typeof opts.stylize},${insp === nodeUtil.inspect || insp === inspect}>`; } }
class CustomObj { [Symbol.for('nodejs.util.inspect.custom')]() { return { replaced: true, arr: [1, 2] }; } }
class MyError extends Error { constructor(m) { super(m); this.name = 'MyError'; this.extra = 42; } }
class MyMap extends Map {}
class MyArray extends Array {}
function OldStyle() { this.x = 1; }
OldStyle.prototype.method = function () {};

function makeCircular() {
  const a = { name: 'a' };
  const b = { name: 'b', a };
  a.b = b;
  a.self = a;
  return a;
}
function makeCircularArr() { const arr = [1, 2]; arr.push(arr); return arr; }
function makeCircularMap() { const m = new Map(); m.set('self', m); return m; }
function makeErrWithCause() {
  const inner = new TypeError('inner problem');
  const err = new Error('outer', { cause: inner });
  err.code = 'E_OUTER';
  return err;
}
function makeErrNoStack() { const e = new Error('nostack'); e.stack = undefined; delete e.stack; return e; }
function makeAggregate() { return new AggregateError([new Error('a'), new RangeError('b')], 'many'); }
function sparse() { const a = [1, , 3]; a[10] = 5; return a; }
function withProps() { const a = [1, 2]; a.extra = 'x'; return a; }
function args() { return arguments; }
const sym = Symbol('desc');
const objWithSym = { [sym]: 1, regular: 2, [Symbol()]: 3 };
const nonEnum = Object.defineProperty({ visible: 1 }, 'hidden', { value: 2, enumerable: false });
const getters = {
  get g() { return 1; },
  set s(v) {},
  get gs() { return 2; },
  set gs(v) {},
};
const nullProto = Object.assign(Object.create(null), { a: 1, b: { c: 2 } });
const nullProtoEmpty = Object.create(null);
const date = new Date(Date.UTC(2020, 0, 2, 3, 4, 5, 6));
const invalidDate = new Date(NaN);
const dateWithProps = Object.assign(new Date(0), { foo: 'bar' });
const reWithProps = Object.assign(/abc/gi, { foo: 1 });
const fnWithProps = Object.assign(function named() {}, { prop: 1 });
const boxed = [new Number(3), new String('str'), new Boolean(false), Object(Symbol('bx')), Object(10n), new Number(-0)];
const tagged = { [Symbol.toStringTag]: 'Tagged', a: 1 };
class TaggedClass { get [Symbol.toStringTag]() { return 'TC'; } }

const longString = 'x'.repeat(120);
const multiLineString = 'line one\nline two\nline three which is quite a lot longer than the others are';
const nested = { a: { b: { c: { d: { e: 1 } } } }, arr: [[[[1]]]] };
const longObj = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, i]));
const wideObj = { alpha: 'aaaaaaaaaaaaaaa', beta: 'bbbbbbbbbbbbbbbbb', gamma: 'ccccccccccccccccc', delta: 'ddddddddd' };
const numbers = Array.from({ length: 30 }, (_, i) => i * 7);
const strings = Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i).repeat(i % 5 + 1));
const mixed = [1, 'two', { three: 3 }, [4], null, undefined, true, 8n, Symbol('nine')];
const big = Array.from({ length: 150 }, (_, i) => i);
const bigStrings = Array.from({ length: 120 }, (_, i) => `item-${i}`);
const objsInArray = Array.from({ length: 8 }, (_, i) => ({ id: i, name: `n${i}` }));

// [label, () => value]
const values = [
  ['undefined', () => undefined], ['null', () => null], ['true', () => true], ['zero', () => 0],
  ['negzero', () => -0], ['float', () => 1.5], ['NaN', () => NaN], ['Infinity', () => -Infinity],
  ['bigint', () => 123n], ['symbol', () => Symbol('s')], ['symbol-empty', () => Symbol()],
  ['string', () => 'hello'], ['string-quote', () => "it's"], ['string-both', () => `it's "x"`],
  ['string-all', () => 'it\'s "x" `y`'], ['string-ctl', () => 'a\nb\tc\u0001\u007f\\'],
  ['string-surrogate', () => 'lone \ud800 end'], ['string-emoji', () => 'smile 😀'],
  ['empty-obj', () => ({})], ['empty-arr', () => []], ['simple-obj', () => ({ a: 1, b: 'x' })],
  ['simple-arr', () => [1, 2, 3]], ['nested', () => nested], ['long-obj', () => longObj],
  ['wide-obj', () => wideObj], ['numbers', () => numbers], ['strings', () => strings],
  ['mixed', () => mixed], ['big-arr', () => big], ['big-strings', () => bigStrings],
  ['objs-in-arr', () => objsInArray], ['in-obj-long-str', () => ({ s: longString })],
  ['long-string', () => longString], ['multiline-in-obj', () => ({ text: multiLineString })],
  ['keys-quoted', () => ({ 'a-b': 1, 'with space': 2, valid_id: 3, 123: 4, '': 5, "it's": 6 })],
  ['__proto__-key', () => JSON.parse('{"__proto__": 1}')],
  ['class-instance', () => new Foo()], ['subclass', () => new Bar()], ['empty-class', () => new Empty()],
  ['old-style', () => new OldStyle()], ['custom-inspect', () => new CustomInspect()],
  ['custom-obj', () => new CustomObj()], ['custom-nested', () => ({ x: new CustomInspect() })],
  ['circular', makeCircular], ['circular-arr', makeCircularArr], ['circular-map', makeCircularMap],
  ['two-circular', () => { const x = makeCircular(); const y = makeCircular(); return { x, y, again: x }; }],
  ['null-proto', () => nullProto], ['null-proto-empty', () => nullProtoEmpty],
  ['null-proto-arr', () => Object.setPrototypeOf([1, 2], null)],
  ['map', () => new Map([['a', 1], [{ k: 1 }, [1, 2]]])], ['set', () => new Set([1, 'a', { o: 1 }])],
  ['empty-map', () => new Map()], ['empty-set', () => new Set()], ['map-sub', () => new MyMap([[1, 2]])],
  ['arr-sub', () => MyArray.from([1, 2])], ['weakmap', () => new WeakMap()], ['weakset', () => new WeakSet()],
  ['date', () => date], ['invalid-date', () => invalidDate], ['date-props', () => dateWithProps],
  ['regexp', () => /ab+c/gimsuy], ['regexp-props', () => reWithProps], ['fn', () => function foo() {}],
  ['anon-fn', () => (0, function () {})], ['arrow', () => () => {}], ['async', () => async function af() {}],
  ['gen', () => function* g() {}], ['async-gen', () => async function* ag() {}],
  ['class', () => Foo], ['class-extends', () => Bar], ['class-static', () => WithStatic],
  ['anon-class', () => (0, class {})], ['fn-props', () => fnWithProps], ['builtin-fn', () => Math.max],
  ['error', () => new Error('boom')], ['type-error', () => new TypeError('bad type')],
  ['error-props', () => Object.assign(new Error('with props'), { code: 'E_X', info: { a: 1 } })],
  ['my-error', () => new MyError('custom')], ['error-cause', makeErrWithCause],
  ['error-nostack', makeErrNoStack], ['aggregate', makeAggregate],
  ['error-in-obj', () => ({ err: new Error('nested') })], ['error-in-arr', () => [new RangeError('r')]],
  ['error-empty-msg', () => new Error('')],
  ['error-renamed', () => { const e = new Error('m'); e.name = 'Renamed'; return e; }],
  ['error-null-proto', () => Object.setPrototypeOf(new Error('np'), null)],
  ['uint8', () => new Uint8Array([1, 2, 3])], ['float64', () => new Float64Array([1.5, -0, NaN])],
  ['bigint64', () => new BigInt64Array([1n, -2n])], ['empty-typed', () => new Int16Array(0)],
  ['big-typed', () => new Uint8Array(200)], ['arraybuffer', () => new Uint8Array([1, 2, 255]).buffer],
  ['dataview', () => new DataView(new ArrayBuffer(4), 1, 2)],
  ['sparse', sparse], ['arr-props', withProps], ['holes', () => new Array(5)], ['arguments', () => args(1, 'a')],
  ['symbol-keys', () => objWithSym], ['non-enum', () => nonEnum], ['getters', () => getters],
  ['boxed', () => boxed], ['tagged', () => tagged], ['tagged-class', () => new TaggedClass()],
  ['global-math', () => Math], ['json', () => JSON], ['promise-ctor', () => Promise],
  ['url', () => new URL('https://user:pw@example.com:8080/p/a/t/h?query=string#hash')],
  ['urlsearchparams-in-obj', () => ({ u: new URL('http://a.b/') })],
  ['deep-arrays', () => [[1, [2, [3, [4, [5]]]]]]],
  ['obj-many-short', () => ({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10, k: 11, l: 12, m: 13, n: 14, o: 15, p: 16, q: 17, r: 18, s: 19, t: 20, u: 21, v: 22, w: 23, x: 24 })],
  ['package-json-like', () => ({ name: 'my-package', version: '1.0.0', scripts: { build: 'tsc -p .', test: 'node --test' }, dependencies: { react: '^18.2.0', 'react-dom': '^18.2.0' }, keywords: ['a', 'b'] })],
  ['matrix', () => [[1, 2, 3], [4, 5, 6], [7, 8, 9]]],
  ['arr-of-long-str', () => ['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)]],
  ['map-of-objs', () => new Map([['first', { a: 1, b: [1, 2, 3] }], ['second', { nested: { deep: { deeper: 1 } } }]])],
  ['set-of-arrs', () => new Set([[1, 2], [3, 4]])],
  ['obj-with-fn', () => ({ method() {}, arrow: () => 1, klass: class K {} })],
  ['negative-numbers', () => [-1, -22, 333, -4444, 5, 66, -777]],
  ['mixed-len-nums', () => [1, 10, 100, 1000, 10000, 100000, 1000000, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
  ['floats', () => Array.from({ length: 12 }, (_, i) => i / 3)],
];

const optionSets = [
  undefined,
  { depth: 0 }, { depth: 1 }, { depth: Infinity }, { depth: null },
  { compact: false }, { compact: true }, { compact: 1 }, { breakLength: Infinity }, { breakLength: 40 },
  { sorted: true }, { showHidden: true }, { colors: true }, { getters: true }, { customInspect: false },
  { maxArrayLength: 2 }, { maxArrayLength: 0 }, { maxStringLength: 4 }, { numericSeparator: true },
  { compact: false, sorted: true, depth: 1000, customInspect: false },
];

// Known engine-introspection gaps (cannot be matched from pure JS).
// WeakMap/WeakSet entries cannot be enumerated from JS, so showHidden prints '<items unknown>'.
const skipWithShowHidden = new Set(['weakmap', 'weakset']);

test('inspect matches node across values and option sets', () => {
  const failures = [];
  let count = 0;
  for (const opts of optionSets) {
    for (const [label, make] of values) {
      if (opts?.showHidden && skipWithShowHidden.has(label)) continue;
      const v = make();
      let expected;
      try { expected = nodeUtil.inspect(v, opts); } catch (e) { expected = `THROW ${e.message}`; }
      let actual;
      try { actual = inspect(v, opts); } catch (e) { actual = `THROW ${e.stack}`; }
      count++;
      if (actual !== expected) failures.push(`[${label}] opts=${JSON.stringify(opts)}\n--- ours\n${actual}\n--- node\n${expected}`);
    }
  }
  assert.ok(count > 1500, `ran ${count}`);
  assert.equal(failures.length, 0, `${failures.length} mismatches:\n${failures.slice(0, 8).join('\n\n')}`);
});

test('inspect: showHidden on functions/classes (own props only differ by engine)', () => {
  // Node shows [length] / [name] / [prototype] for functions with showHidden.
  for (const v of [function foo() {}, class A {}, () => 1]) {
    assert.equal(inspect(v, { showHidden: true }), nodeUtil.inspect(v, { showHidden: true }));
  }
});

test('Buffer formatting matches node Buffer', () => {
  const cases = [[], [104, 105], Array.from({ length: 60 }, (_, i) => i), Array.from({ length: 51 }, () => 255)];
  for (const bytes of cases) {
    const ours = NpmBuffer.from(bytes);
    const theirs = Buffer.from(bytes);
    assert.equal(inspect(ours), nodeUtil.inspect(theirs));
    assert.equal(inspect({ buf: ours }), nodeUtil.inspect({ buf: theirs }));
    assert.equal(inspect([ours]), nodeUtil.inspect([theirs]));
  }
  const withProp = Object.assign(NpmBuffer.from('ab'), { extra: 1 });
  assert.equal(inspect(withProp), nodeUtil.inspect(Object.assign(Buffer.from('ab'), { extra: 1 })));
  assert.equal(named.isBuffer(NpmBuffer.from('x')), true);
  assert.equal(named.isBuffer(new Uint8Array(1)), false);
});

test('Promise prints as pending (engine state unavailable)', () => {
  // (Under node --test, async_hooks adds symbol props to promises, so build a bare one.)
  const p = new Promise(() => {});
  for (const s of Object.getOwnPropertySymbols(p)) delete p[s];
  assert.equal(inspect(p), 'Promise { <pending> }');
  assert.equal(inspect({ p }), '{ p: Promise { <pending> } }');
  assert.equal(inspect(Object.assign(p, { x: 1 })), 'Promise { <pending>, x: 1 }');
});

test('non-V8 (Firefox/Safari) stacks are normalised to V8 shape', () => {
  const e = new TypeError('bad thing');
  e.stack = 'foo@http://x/a.js:1:2\nbar@http://x/b.js:3:4\n@http://x/c.js:5:6\n';
  e.code = 'X';
  assert.equal(inspect(e), "TypeError: bad thing\n    at foo (http://x/a.js:1:2)\n    at bar (http://x/b.js:3:4)\n    at http://x/c.js:5:6 {\n  code: 'X'\n}");
  const noFrames = new Error('m');
  noFrames.stack = 'Error: m';
  assert.equal(inspect(noFrames), '[Error: m]');
});

test('iterators and weak collections print placeholders', () => {
  assert.equal(inspect(new Map([[1, 2]]).entries()), '[Map Iterator] { <items unknown> }');
  assert.equal(inspect(new Set([1]).values()), '[Set Iterator] { <items unknown> }');
  assert.equal(inspect(new WeakMap(), { showHidden: true }), 'WeakMap { <items unknown> }');
});

test('custom inspect receives (depth, options, inspect)', () => {
  let got;
  const obj = { [inspect.custom](depth, options, insp) { got = { depth, options, insp }; return 'X'; } };
  assert.equal(inspect({ a: { b: obj } }), '{ a: { b: X } }');
  assert.equal(got.depth, 0);
  assert.equal(got.insp, inspect);
  assert.equal(typeof got.options.stylize, 'function');
  assert.equal(inspect.custom, Symbol.for('nodejs.util.inspect.custom'));
  // multi-line custom output gets re-indented
  const ml = { [inspect.custom]() { return 'a\nb'; } };
  assert.equal(inspect({ x: { y: ml } }), nodeUtil.inspect({ x: { y: ml } }));
});

test('inspect.defaultOptions, colors, styles', () => {
  assert.deepEqual({ ...inspect.defaultOptions }, { ...nodeUtil.inspect.defaultOptions });
  assert.deepEqual(Object.keys(inspect.colors), Object.keys(nodeUtil.inspect.colors));
  assert.deepEqual({ ...inspect.styles }, { ...nodeUtil.inspect.styles });
  assert.deepEqual(inspect.colors.grey, [90, 39]);
  const prev = inspect.defaultOptions.depth;
  inspect.defaultOptions = { depth: 0 };
  try {
    assert.equal(inspect({ a: { b: 1 } }), '{ a: [Object] }');
  } finally {
    inspect.defaultOptions = { depth: prev };
  }
  assert.throws(() => { inspect.defaultOptions = null; }, { code: 'ERR_INVALID_ARG_TYPE' });
});

test('inspect legacy (value, showHidden, depth, colors) signature', () => {
  const v = { a: { b: { c: { d: 1 } } } };
  assert.equal(inspect(v, false, 0), nodeUtil.inspect(v, false, 0));
  assert.equal(inspect(v, false, 5, true), nodeUtil.inspect(v, false, 5, true));
  assert.equal(inspect([1], true), nodeUtil.inspect([1], true));
});

test('format / formatWithOptions match node', () => {
  const cases = [
    [], ['plain'], ['%s', 'str'], ['%s', 42], ['%s', -0], ['%s', 10n], ['%s', { a: 1 }], ['%s', [1, [2]]],
    ['%s', null], ['%s', undefined], ['%s', Symbol('q')], ['%s', new Error('e')], ['%s', new Date(0)],
    ['%s', { toString() { return 'custom'; } }], ['%s', new (class X { toString() { return 'cls'; } })()],
    ['%d', '42'], ['%d', 1.5], ['%d', 10n], ['%d', {}], ['%d', Symbol('x')], ['%i', '42.9'], ['%i', 7n],
    ['%f', '1.25x'], ['%f', Symbol('y')], ['%j', { a: [1] }], ['%j', makeCircular()], ['%o', { a: [1, 2] }],
    ['%O', { a: { b: { c: { d: 1 } } } }], ['%c', 'color: red'], ['100%'], ['100%%'], ['%% %s', 'x'],
    ['%s %s', 'only-one'], ['%x', 1], ['a', 'b', 3, { c: 4 }], [1, 2, 'three'], [{ a: 1 }, 'str'],
    ['%s:%s', 'a', 'b', 'extra', { e: 1 }], ['%', 1], ['%s%', 'a'], ['%sx%d', 'a', 2],
    [new Error('first-arg')], ['%s', 'a\nb'], ['x', 'multi\nline'],
  ];
  for (const c of cases) {
    assert.equal(util.format(...c), nodeUtil.format(...c), `format(${c.map(String).join(', ')})`);
  }
  for (const c of cases) {
    assert.equal(util.formatWithOptions({ colors: true, numericSeparator: true }, ...c),
      nodeUtil.formatWithOptions({ colors: true, numericSeparator: true }, ...c));
  }
  assert.throws(() => util.formatWithOptions(null, 'x'), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('types match node util.types', () => {
  const samples = [
    undefined, null, 1, 'a', {}, [], new Map(), new Set(), new WeakMap(), new WeakSet(), new Date(),
    /x/, RegExp.prototype, new Error('x'), new TypeError('t'), Object.create(Error.prototype),
    new Uint8Array(1), new Float32Array(1), new BigUint64Array(1), new ArrayBuffer(1),
    new SharedArrayBuffer(1), new DataView(new ArrayBuffer(1)), Promise.resolve(), { then() {} },
    async () => {}, async function* () {}, function* () {}, (function* () {})(), (async function* () {})(),
    () => {}, new Map().entries(), new Set().values(), [].values(), (function () { return arguments; })(),
    new Number(1), new String(''), new Boolean(true), Object(Symbol()), Object(1n), Symbol(),
    { [Symbol.toStringTag]: 'Map' }, Object.create(Map.prototype), NpmBuffer.from('x'),
  ];
  const typeNames = Object.keys(nodeUtil.types).filter((k) => !['isExternal', 'isProxy', 'isModuleNamespaceObject', 'isKeyObject', 'isCryptoKey'].includes(k));
  for (const name of typeNames) {
    assert.equal(typeof utilTypes[name], 'function', `missing types.${name}`);
    samples.forEach((s, i) => {
      assert.equal(utilTypes[name](s), nodeUtil.types[name](s), `types.${name}(sample #${i})`);
    });
  }
  assert.equal(util.types, utilTypes);
  assert.equal(utilTypes.isProxy(new Proxy({}, {})), false);
});

test('legacy is* helpers: removed from util in Node 23+, kept as internal named exports', () => {
  const removed = ['isBoolean', 'isNull', 'isNullOrUndefined', 'isNumber', 'isObject', 'isPrimitive', 'isRegExp', 'isString', 'isSymbol', 'isUndefined', 'isDate', 'isError', 'isFunction', 'isBuffer', 'log', 'getCallSite'];
  for (const name of removed) assert.equal(util[name], undefined, `util.${name} should be removed`);
  assert.equal(util.isArray([]), true);
  const samples = [undefined, null, 0, '', 's', true, Symbol(), {}, [], () => {}, new Error(), new Date(), /r/, 1n];
  const expected = {
    isBoolean: (v) => typeof v === 'boolean', isNull: (v) => v === null, isNullOrUndefined: (v) => v == null,
    isNumber: (v) => typeof v === 'number', isString: (v) => typeof v === 'string', isSymbol: (v) => typeof v === 'symbol',
    isUndefined: (v) => v === undefined, isObject: (v) => v !== null && typeof v === 'object', isFunction: (v) => typeof v === 'function',
    isPrimitive: (v) => v === null || (typeof v !== 'object' && typeof v !== 'function'),
  };
  for (const [name, fn] of Object.entries(expected)) for (const s of samples) assert.equal(named[name](s), fn(s), name);
});

test('module shape: every node util export exists', () => {
  const missing = Object.keys(nodeUtil).filter((k) => !(k in util));
  assert.deepEqual(missing, []);
  for (const k of Object.keys(util)) assert.equal(named[k], util[k], `named export ${k}`);
});

test('inherits supports old-style constructors', () => {
  function Base() { this.base = true; }
  Base.prototype.hello = function () { return 'hi'; };
  function Child() { Base.call(this); }
  util.inherits(Child, Base);
  const c = new Child();
  assert.equal(c.hello(), 'hi');
  assert.equal(Child.super_, Base);
  assert.ok(c instanceof Base);
  assert.throws(() => util.inherits(Child, null), (e) => e.code === 'ERR_INVALID_ARG_TYPE' && e.message === (() => { try { nodeUtil.inherits(Child, null); } catch (n) { return n.message; } })());
  assert.throws(() => util.inherits(Child, Object.create(null)), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('promisify', async () => {
  const fn = (a, b, cb) => setTimeout(() => cb(null, a + b), 1);
  assert.equal(await util.promisify(fn)(1, 2), 3);
  const failing = (cb) => cb(new Error('nope'));
  await assert.rejects(util.promisify(failing)(), /nope/);
  const custom = () => {};
  const customImpl = async () => 'custom';
  custom[util.promisify.custom] = customImpl;
  assert.equal(util.promisify(custom), customImpl);
  assert.equal(util.promisify.custom, Symbol.for('nodejs.util.promisify.custom'));
  const p = util.promisify(function named(cb) { cb(null, this); });
  assert.equal(p.name, 'named');
  const ctx = { p };
  assert.equal(await ctx.p(), ctx);
  // multiple callback values via customPromisifyArgs
  const multi = (cb) => cb(null, 'out', 'err');
  multi[named.customPromisifyArgs] = ['stdout', 'stderr'];
  assert.deepEqual(await util.promisify(multi)(), { stdout: 'out', stderr: 'err' });
  assert.throws(() => util.promisify(1), (e) => e.code === 'ERR_INVALID_ARG_TYPE' && e.message === 'The "original" argument must be of type function. Received type number (1)');
  const once = util.promisify(fn);
  assert.equal(util.promisify(once), once);
});

test('callbackify', async () => {
  const cbified = util.callbackify(async (x) => x * 2);
  assert.equal(cbified.name, nodeUtil.callbackify(async function a() {}).name.replace('a', '') || cbified.name);
  const r = await new Promise((res) => cbified(21, (err, v) => res([err, v])));
  assert.deepEqual(r, [null, 42]);
  const rejNull = util.callbackify(() => Promise.reject(null));
  const err = await new Promise((res) => rejNull((e) => res(e)));
  assert.equal(err.code, 'ERR_FALSY_VALUE_REJECTION');
  assert.equal(err.reason, null);
  async function named() {}
  assert.equal(util.callbackify(named).name, 'namedCallbackified');
  assert.equal(util.callbackify(named).length, 1);
});

test('deprecate warns once via process.emitWarning', () => {
  const warnings = [];
  const orig = process.emitWarning;
  process.emitWarning = (...a) => warnings.push(a);
  try {
    const dep = util.deprecate((x) => x + 1, 'old api', 'DEP_TEST_1');
    assert.equal(dep(1), 2);
    assert.equal(dep(2), 3);
    const dep2 = util.deprecate(() => 0, 'old api 2', 'DEP_TEST_1');
    dep2();
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].slice(0, 3), ['old api', 'DeprecationWarning', 'DEP_TEST_1']);
    class K { constructor(v) { this.v = v; } }
    const DK = util.deprecate(K, 'class dep');
    assert.equal(new DK(5).v, 5);
    assert.ok(new DK(1) instanceof K);
  } finally {
    process.emitWarning = orig;
  }
});

test('debuglog respects NODE_DEBUG', () => {
  const prev = process.env.NODE_DEBUG;
  process.env.NODE_DEBUG = 'foo,ba*';
  const writes = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (s) => { writes.push(s); return true; };
  try {
    // A fresh module instance is not possible here, so test via the lazily-initialised env.
    const foo = util.debuglog('foo');
    const bar = util.debuglog('bar');
    const nope = util.debuglog('nope');
    assert.equal(foo.enabled, true);
    assert.equal(bar.enabled, true);
    assert.equal(nope.enabled, false);
    foo('hello %d', 5);
    nope('hidden');
    assert.equal(writes.length, 1);
    assert.match(writes[0], /^FOO \d+: hello 5\n$/);
    assert.equal(util.debug, util.debuglog);
  } finally {
    process.stderr.write = origWrite;
    if (prev === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = prev;
  }
});

test('isDeepStrictEqual', () => {
  assert.equal(util.isDeepStrictEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(util.isDeepStrictEqual({ a: 1 }, { a: '1' }), false);
  assert.equal(util.isDeepStrictEqual(new Set([1]), new Set([1])), true);
  assert.equal(util.isDeepStrictEqual(NaN, NaN), true);
  assert.equal(util.isDeepStrictEqual(0, -0), false);
});

test('system errors', () => {
  const ours = util.getSystemErrorMap();
  const theirs = nodeUtil.getSystemErrorMap();
  assert.deepEqual([...ours], [...theirs]);
  for (const errno of [-2, -13, -17, -98, -111, -4095, -9999]) {
    assert.equal(util.getSystemErrorName(errno), nodeUtil.getSystemErrorName(errno));
    if (nodeUtil.getSystemErrorMessage) assert.equal(util.getSystemErrorMessage(errno), nodeUtil.getSystemErrorMessage(errno));
  }
  for (const bad of [0, 1, 1.5, 'x']) {
    let theirsErr; try { nodeUtil.getSystemErrorName(bad); } catch (e) { theirsErr = e; }
    assert.throws(() => util.getSystemErrorName(bad), (e) => e.code === theirsErr.code && e.message === theirsErr.message && e.name === theirsErr.name);
  }
  const ex = util._errnoException(-2, 'open', 'foo.txt');
  const nex = nodeUtil._errnoException(-2, 'open', 'foo.txt');
  assert.equal(ex.message, nex.message);
  assert.equal(ex.code, nex.code);
  assert.equal(ex.errno, nex.errno);
  const hp = util._exceptionWithHostPort(-111, 'connect', '127.0.0.1', 80);
  const nhp = nodeUtil._exceptionWithHostPort(-111, 'connect', '127.0.0.1', 80);
  assert.equal(hp.message, nhp.message);
  assert.equal(hp.code, nhp.code);
  assert.equal(hp.port, nhp.port);
});

test('parseArgs matches node', () => {
  const configs = [
    { args: ['-f', '--bar', 'b'], options: { foo: { type: 'boolean', short: 'f' }, bar: { type: 'string' } } },
    { args: ['--foo=x', '-abc', 'pos'], options: { foo: { type: 'string' }, a: { type: 'boolean' }, b: { type: 'boolean' }, c: { type: 'boolean' } }, allowPositionals: true },
    { args: ['-vvv', '-ofile.txt'], options: { v: { type: 'boolean', multiple: true }, out: { type: 'string', short: 'o' } } },
    { args: ['--x', '1', '--x', '2'], options: { x: { type: 'string', multiple: true } } },
    { args: [], options: { d: { type: 'string', default: 'def' }, m: { type: 'boolean', multiple: true, default: [true] } } },
    { args: ['--', '--not-an-option', 'p'], options: {}, allowPositionals: true, tokens: true },
    { args: ['-ab', '--long', 'v', 'pos', '-x'], options: { long: { type: 'string' } }, strict: false, tokens: true },
    { args: ['--no-color'], options: { color: { type: 'boolean' } }, allowNegative: true },
    { args: ['--unknown'], options: {} },
    { args: ['positional'], options: {} },
    { args: ['--str'], options: { str: { type: 'string' } } },
    { args: ['--bool=1'], options: { bool: { type: 'boolean' } } },
    { args: ['--str', '-x'], options: { str: { type: 'string' } } },
    { args: ['-s', '--y'], options: { str: { type: 'string', short: 's' } } },
    { args: ['--unknown'], options: {}, allowPositionals: true },
    { args: ['-x'], options: { x: { type: 'number' } } },
    { args: ['-x'], options: { x: { type: 'string', short: 'xx' } } },
    { args: ['-x'], options: { x: { type: 'string', default: 1 } } },
    { args: 'nope' },
  ];
  for (const cfg of configs) {
    let expected, actual;
    try { expected = nodeUtil.parseArgs(structuredClone(cfg)); } catch (e) { expected = { error: e.code, message: e.message, name: e.name }; }
    try { actual = util.parseArgs(structuredClone(cfg)); } catch (e) { actual = { error: e.code, message: e.message, name: e.name }; }
    assert.deepEqual(actual, expected, JSON.stringify(cfg));
  }
  const prevArgv = process.argv;
  process.argv = ['node', 'script', '--flag'];
  try {
    assert.deepEqual(util.parseArgs({ options: { flag: { type: 'boolean' } } }).values, { __proto__: null, flag: true });
  } finally {
    process.argv = prevArgv;
  }
});

test('stripVTControlCharacters / toUSVString / styleText', () => {
  for (const s of ['\u001b[31mred\u001b[39m', '\u001b]8;;http://x\u0007link\u001b]8;;\u0007', 'plain', '\u001b[1;2Hpos']) {
    assert.equal(util.stripVTControlCharacters(s), nodeUtil.stripVTControlCharacters(s));
  }
  assert.throws(() => util.stripVTControlCharacters(1), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal(util.toUSVString('a\ud800b\udc00'), nodeUtil.toUSVString('a\ud800b\udc00'));
  for (const [fmt, text] of [['red', 'x'], [['bold', 'underline'], 'y'], ['none', 'z'], [['red', 'bgBlue'], `a${nodeUtil.styleText('red', 'b', { validateStream: false })}c`], ['bold', `a${'\u001b[22m'}b`]]) {
    assert.equal(util.styleText(fmt, text, { validateStream: false }), nodeUtil.styleText(fmt, text, { validateStream: false }));
  }
  assert.throws(() => util.styleText('nocolor', 'x', { validateStream: false }), { code: 'ERR_INVALID_ARG_VALUE' });
  assert.equal(util.styleText('red', 'x', { stream: { isTTY: false } }), 'x');
  assert.equal(util.styleText('red', 'x', { stream: { isTTY: true, getColorDepth: () => 8 } }), '\u001b[31mx\u001b[39m');
});

test('MIMEType / MIMEParams', () => {
  for (const s of ['text/html', 'Text/HTML; Charset="utf-8"; a=b', 'application/json;x="a\\"b"', 'image/svg+xml ;  q=0.5']) {
    const a = new util.MIMEType(s);
    const b = new nodeUtil.MIMEType(s);
    assert.equal(String(a), String(b));
    assert.equal(a.essence, b.essence);
    assert.deepEqual([...a.params], [...b.params]);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  }
  assert.throws(() => new util.MIMEType('bad'), { code: 'ERR_INVALID_MIME_SYNTAX' });
  const p = new util.MIMEParams();
  p.set('a', 'b c');
  assert.equal(String(p), 'a="b c"');
});

test('aborted / transferable helpers / TextEncoder', async () => {
  const ac = new AbortController();
  const p = util.aborted(ac.signal, {});
  let done = false;
  p.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 1));
  assert.equal(done, false);
  ac.abort();
  await p;
  await util.aborted(AbortSignal.abort(), {});
  await assert.rejects(util.aborted({}, {}), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.ok(util.transferableAbortController() instanceof AbortController);
  assert.equal(util.TextEncoder, globalThis.TextEncoder);
  assert.equal(new util.TextDecoder().decode(new util.TextEncoder().encode('hé')), 'hé');
});

test('parseEnv', () => {
  const src = 'A=1\nexport B = two \n# comment\nC="multi\\nline"\nD=\'single # not comment\'\nE=val # trailing\nEMPTY=\n';
  assert.deepEqual(util.parseEnv(src), nodeUtil.parseEnv(src));
});
