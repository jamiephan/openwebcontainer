import { test } from 'node:test';
import nodeAssert from 'node:assert';
import nodeUtil from 'node:util';
import { isDeepEqual, isDeepStrictEqual } from '../../src/node/_comparisons.js';

function nodeLoose(a, b) {
  try {
    nodeAssert.deepEqual(a, b);
    return true;
  } catch (e) {
    if (e.code === 'ERR_ASSERTION') return false;
    throw e;
  }
}

function makeCircular() {
  const a = { name: 'a' };
  a.self = a;
  return a;
}
function makeCircular2() {
  const a = { name: 'a' };
  a.self = { name: 'a', self: a };
  return a;
}
function arrCirc() {
  const a = [1];
  a.push(a);
  return a;
}
class Foo {
  constructor(x) {
    this.x = x;
  }
}
class Bar {
  constructor(x) {
    this.x = x;
  }
}
const sym = Symbol('s');
const sym2 = Symbol('t');
const objA = { a: 1 };
const fn = () => {};
function args() {
  return arguments;
}
function nonEnum(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: false });
  return obj;
}
function errWithProp(msg, k, v) {
  const e = new Error(msg);
  e[k] = v;
  return e;
}
function regexpLast(src, li) {
  const r = new RegExp(src, 'g');
  r.lastIndex = li;
  return r;
}
function arrWithProp(arr, k, v) {
  arr[k] = v;
  return arr;
}
const buf1 = new Uint8Array([1, 2, 3]);

// [label, a, b]
const pairs = [
  ['nums eq', 1, 1],
  ['nums ne', 1, 2],
  ['num/str', 1, '1'],
  ['str/num', '1', 1],
  ['0/-0', 0, -0],
  ['-0/-0', -0, -0],
  ['NaN', NaN, NaN],
  ['NaN/0', NaN, 0],
  ['null/undef', null, undefined],
  ['undef/undef', undefined, undefined],
  ['null/null', null, null],
  ['null/{}', null, {}],
  ['true/1', true, 1],
  ['false/0', false, 0],
  ['""/0', '', 0],
  ['bigint', 1n, 1n],
  ['bigint/num', 1n, 1],
  ['sym same', sym, sym],
  ['sym diff', sym, sym2],
  ['fn same', fn, fn],
  ['fn diff', fn, () => {}],
  ['{} {}', {}, {}],
  ['obj eq', { a: 1, b: 'x' }, { a: 1, b: 'x' }],
  ['obj order', { a: 1, b: 2 }, { b: 2, a: 1 }],
  ['obj ne val', { a: 1 }, { a: 2 }],
  ['obj loose val', { a: 1 }, { a: '1' }],
  ['obj extra key', { a: 1 }, { a: 1, b: 2 }],
  ['obj undef key', { a: undefined }, {}],
  ['obj undef both', { a: undefined }, { b: undefined }],
  ['nested eq', { a: { b: { c: [1, 2, { d: 3 }] } } }, { a: { b: { c: [1, 2, { d: 3 }] } } }],
  ['nested ne', { a: { b: { c: [1, 2, { d: 3 }] } } }, { a: { b: { c: [1, 2, { d: 4 }] } } }],
  ['arr eq', [1, 2, 3], [1, 2, 3]],
  ['arr ne', [1, 2, 3], [1, 2, 4]],
  ['arr len', [1, 2], [1, 2, 3]],
  ['arr loose', [1, 2], ['1', '2']],
  ['arr/obj', [], {}],
  ['arr/obj idx', [1], { 0: 1 }],
  ['arr/args', [1], args(1)],
  ['args/args', args(1, 2), args(1, 2)],
  ['args/obj', args(1), { 0: 1 }],
  ['sparse', [, 1], [, 1]], // eslint-disable-line no-sparse-arrays
  ['sparse/undef', [, 1], [undefined, 1]], // eslint-disable-line no-sparse-arrays
  ['arr prop', arrWithProp([1], 'x', 1), arrWithProp([1], 'x', 1)],
  ['arr prop ne', arrWithProp([1], 'x', 1), arrWithProp([1], 'x', 2)],
  ['arr prop missing', arrWithProp([1], 'x', 1), [1]],
  ['arr sym prop', arrWithProp([1], sym, 1), [1]],
  ['proto diff', new Foo(1), new Bar(1)],
  ['proto same', new Foo(1), new Foo(1)],
  ['class vs plain', new Foo(1), { x: 1 }],
  ['null proto', Object.create(null), {}],
  ['null proto both', Object.assign(Object.create(null), { a: 1 }), Object.assign(Object.create(null), { a: 1 })],
  ['sym key eq', { [sym]: 1 }, { [sym]: 1 }],
  ['sym key ne', { [sym]: 1 }, { [sym]: 2 }],
  ['sym key missing', { [sym]: 1 }, {}],
  ['sym key missing rev', {}, { [sym]: 1 }],
  ['sym nonenum', nonEnum({}, sym, 1), {}],
  ['nonenum key', nonEnum({ a: 1 }, 'b', 2), { a: 1 }],
  ['date eq', new Date(0), new Date(0)],
  ['date ne', new Date(0), new Date(1)],
  ['date/obj', new Date(0), {}],
  ['date prop', Object.assign(new Date(0), { x: 1 }), new Date(0)],
  ['invalid dates', new Date(NaN), new Date(NaN)],
  ['re eq', /a/g, /a/g],
  ['re flags', /a/g, /a/i],
  ['re src', /a/, /b/],
  ['re lastIndex', regexpLast('a', 1), regexpLast('a', 2)],
  ['re/obj', /a/, {}],
  ['err eq', new Error('a'), new Error('a')],
  ['err msg', new Error('a'), new Error('b')],
  ['err type', new Error('a'), new TypeError('a')],
  ['err prop', errWithProp('a', 'code', 1), errWithProp('a', 'code', 1)],
  ['err prop ne', errWithProp('a', 'code', 1), errWithProp('a', 'code', 2)],
  ['err cause', new Error('a', { cause: 1 }), new Error('a', { cause: 1 })],
  ['err cause ne', new Error('a', { cause: 1 }), new Error('a', { cause: 2 })],
  ['err cause missing', new Error('a', { cause: undefined }), new Error('a')],
  ['err/obj', new Error('a'), { message: 'a', name: 'Error' }],
  ['agg errors', new AggregateError([1], 'x'), new AggregateError([1], 'x')],
  ['agg errors ne', new AggregateError([1], 'x'), new AggregateError([2], 'x')],
  ['map eq', new Map([[1, 'a'], [2, 'b']]), new Map([[1, 'a'], [2, 'b']])],
  ['map order', new Map([[1, 'a'], [2, 'b']]), new Map([[2, 'b'], [1, 'a']])],
  ['map ne', new Map([[1, 'a']]), new Map([[1, 'b']])],
  ['map key loose', new Map([[1, 'a']]), new Map([['1', 'a']])],
  ['map val loose', new Map([[1, 1]]), new Map([[1, '1']])],
  ['map obj key', new Map([[{ a: 1 }, 'x']]), new Map([[{ a: 1 }, 'x']])],
  ['map obj key ne', new Map([[{ a: 1 }, 'x']]), new Map([[{ a: 2 }, 'x']])],
  ['map size', new Map([[1, 1]]), new Map()],
  ['map undef', new Map([[1, undefined]]), new Map([[2, undefined]])],
  ['map null key', new Map([[null, 1]]), new Map([[undefined, 1]])],
  ['map/obj', new Map(), {}],
  ['map prop', Object.assign(new Map(), { x: 1 }), new Map()],
  ['set eq', new Set([1, 2, 3]), new Set([3, 2, 1])],
  ['set ne', new Set([1, 2, 3]), new Set([1, 2, 4])],
  ['set loose', new Set([1, 2]), new Set(['1', '2'])],
  ['set obj', new Set([{ a: 1 }, { b: 2 }]), new Set([{ b: 2 }, { a: 1 }])],
  ['set obj ne', new Set([{ a: 1 }]), new Set([{ a: 2 }])],
  ['set nested', new Set([[1, 2], [3]]), new Set([[3], [1, 2]])],
  ['set null', new Set([null]), new Set([undefined])],
  ['set/arr', new Set([1]), [1]],
  ['set NaN', new Set([NaN]), new Set([NaN])],
  ['set same ref', new Set([objA]), new Set([objA])],
  ['weakmap', new WeakMap(), new WeakMap()],
  ['weakset', new WeakSet(), new WeakSet()],
  ['u8 eq', new Uint8Array([1, 2]), new Uint8Array([1, 2])],
  ['u8 ne', new Uint8Array([1, 2]), new Uint8Array([1, 3])],
  ['u8/u16', new Uint8Array([1, 2]), new Uint16Array([1, 2])],
  ['u8/i8', new Uint8Array([1]), new Int8Array([1])],
  ['f64 0/-0', new Float64Array([0]), new Float64Array([-0])],
  ['f64 NaN', new Float64Array([NaN]), new Float64Array([NaN])],
  ['f32 eq', new Float32Array([1.5]), new Float32Array([1.5])],
  ['u8 subarray', buf1.subarray(1), new Uint8Array([2, 3])],
  ['u8 prop', Object.assign(new Uint8Array([1]), { x: 1 }), new Uint8Array([1])],
  ['buffer', Buffer.from('ab'), Buffer.from('ab')],
  ['buffer ne', Buffer.from('ab'), Buffer.from('ac')],
  ['buffer/u8', Buffer.from('ab'), new Uint8Array([97, 98])],
  ['ab eq', new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer],
  ['ab ne', new Uint8Array([1, 2]).buffer, new Uint8Array([1, 3]).buffer],
  ['ab len', new ArrayBuffer(1), new ArrayBuffer(2)],
  ['ab/sab', new ArrayBuffer(1), new SharedArrayBuffer(1)],
  ['sab eq', new SharedArrayBuffer(2), new SharedArrayBuffer(2)],
  ['dataview eq', new DataView(new ArrayBuffer(2)), new DataView(new ArrayBuffer(2))],
  ['dataview ne', new DataView(new Uint8Array([1]).buffer), new DataView(new Uint8Array([2]).buffer)],
  ['dataview/u8', new DataView(new ArrayBuffer(1)), new Uint8Array(1)],
  ['boxed num', new Number(1), new Number(1)],
  ['boxed num ne', new Number(1), new Number(2)],
  ['boxed num/prim', new Number(1), 1],
  ['boxed 0/-0', new Number(0), new Number(-0)],
  ['boxed NaN', new Number(NaN), new Number(NaN)],
  ['boxed str', new String('a'), new String('a')],
  ['boxed str ne', new String('a'), new String('b')],
  ['boxed bool', new Boolean(true), new Boolean(true)],
  ['boxed bool ne', new Boolean(true), new Boolean(false)],
  ['boxed num/str', new Number(1), new String('1')],
  ['boxed bigint', Object(1n), Object(1n)],
  ['boxed sym', Object(sym), Object(sym)],
  ['boxed sym ne', Object(sym), Object(sym2)],
  ['boxed str prop', Object.assign(new String('a'), { x: 1 }), new String('a')],
  ['circular eq', makeCircular(), makeCircular()],
  ['circular vs unrolled', makeCircular(), makeCircular2()],
  ['circular arr', arrCirc(), arrCirc()],
  ['promise', Promise.resolve(1), Promise.resolve(1)],
  ['fn props', Object.assign(() => {}, { a: 1 }), Object.assign(() => {}, { a: 1 })],
  ['objects with fn', { f: fn }, { f: fn }],
  ['objects with diff fn', { f: fn }, { f: () => {} }],
  ['getter', Object.defineProperty({}, 'a', { get: () => 1, enumerable: true }), { a: 1 }],
  ['deep mixed', { m: new Map([['k', new Set([1, [2, { z: 3 }]])]]), d: new Date(5) }, { m: new Map([['k', new Set([1, [2, { z: 3 }]])]]), d: new Date(5) }],
  ['deep mixed ne', { m: new Map([['k', new Set([1, [2, { z: 3 }]])]]) }, { m: new Map([['k', new Set([1, [2, { z: 4 }]])]]) }],
  ['url', new URL('http://a/'), new URL('http://a/')],
  ['url ne', new URL('http://a/'), new URL('http://b/')],
  ['str/String', 'a', new String('a')],
  ['obj/str', {}, ''],
  ['arr nested loose', [[1]], [['1']]],
  ['set loose mixed', new Set([1, '2', {}]), new Set(['1', 2, {}])],
  ['map loose mixed', new Map([[1, {}], ['2', 3]]), new Map([['1', {}], [2, '3']])],
];

test('isDeepStrictEqual matches node util.isDeepStrictEqual', () => {
  const mismatches = [];
  for (const [label, a, b] of pairs) {
    for (const [x, y, dir] of [[a, b, '->'], [b, a, '<-']]) {
      const expected = nodeUtil.isDeepStrictEqual(x, y);
      const actual = isDeepStrictEqual(x, y);
      if (expected !== actual) mismatches.push(`${label} ${dir}: node=${expected} ours=${actual}`);
    }
  }
  nodeAssert.deepStrictEqual(mismatches, []);
});

test('isDeepEqual matches node assert.deepEqual', () => {
  const mismatches = [];
  for (const [label, a, b] of pairs) {
    for (const [x, y, dir] of [[a, b, '->'], [b, a, '<-']]) {
      const expected = nodeLoose(x, y);
      const actual = isDeepEqual(x, y);
      if (expected !== actual) mismatches.push(`${label} ${dir}: node=${expected} ours=${actual}`);
    }
  }
  nodeAssert.deepStrictEqual(mismatches, []);
});

test('self comparison is always equal', () => {
  for (const [label, a] of pairs) {
    if (typeof a === 'number' && Number.isNaN(a)) continue;
    nodeAssert.equal(isDeepStrictEqual(a, a), nodeUtil.isDeepStrictEqual(a, a), label);
    nodeAssert.equal(isDeepEqual(a, a), true, label);
  }
});
