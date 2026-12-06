import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeQs from 'node:querystring';
import qs, * as named from '../../src/node/querystring.js';

const plain = (o) => JSON.parse(JSON.stringify(o));

const parseInputs = [
  '', 'a', 'a=', '=a', '=', '&', '&&', 'a=1', 'a=1&b=2', 'a=1&a=2', 'a=1&a=2&a=3', 'a&b&c', 'a=1&&b=2',
  'foo=bar&baz=qux&baz=quux&corge=', 'a+b=c+d', 'a%20b=c%20d', '%7E=%7e', 'a=%', 'a=%2', 'a=%zz', '%=%',
  'a=%E4%BD%A0%E5%A5%BD', 'a=%E4%BD', 'a=%FF', 'a=b=c', 'a==b', '?a=1', '#a=1', 'a=1#x', 'a[]=1&a[]=2',
  'a[b]=c', '__proto__=1', 'constructor=x&hasOwnProperty=y', 'toString=1', 'a=%2B', 'a=+%2B+', 'a=1;b=2',
  'x=%C3%A9&y=%e2%82%ac', 'ü=é', 'a=%41%42%43', 'a%3Db=c', 'a=%&b=%25', '+=+', '%%=%%', 'a=1&', '&a=1',
  'key=val%0Aue', 'a=%f0%9f%98%80', 'a=%D8%00',
];

test('parse matches node (default options)', () => {
  for (const s of parseInputs) {
    const ours = qs.parse(s);
    assert.equal(Object.getPrototypeOf(ours), null, 'null prototype');
    assert.deepEqual(plain(ours), plain(nodeQs.parse(s)), JSON.stringify(s));
  }
});

test('parse with custom sep/eq/maxKeys/decodeURIComponent', () => {
  const cases = [
    ['a:1;b:2', ';', ':'], ['a=>1||b=>2', '||', '=>'], ['a=1&b=2', ';', undefined], ['a-1,b-2,b-3', ',', '-'],
    ['a::1;;b::2;;', ';;', '::'], ['a1b2', 'b', '1'], ['a=1&b=2', null, null], ['a=1&b=2', '', ''],
    ['a=1&b=2&c=3&d=4', '&', '=', { maxKeys: 2 }], ['a=1&b=2&c=3', '&', '=', { maxKeys: 0 }],
    ['a=1&b=2&c=3', '&', '=', { maxKeys: -1 }], ['&&&a=1&b=2', '&', '=', { maxKeys: 2 }],
    ['a=%41&b=x+y', '&', '=', { decodeURIComponent: (s) => s.toUpperCase() }],
    ['a=%E4&b=%zz', '&', '=', { decodeURIComponent: decodeURIComponent }],
    ['a=%41', '&', '=', { decodeURIComponent: () => { throw new Error('x'); } }],
  ];
  for (const [s, sep, eq, opts] of cases) {
    assert.deepEqual(plain(qs.parse(s, sep, eq, opts)), plain(nodeQs.parse(s, sep, eq, opts)), JSON.stringify([s, sep, eq]));
  }
  const many = Array.from({ length: 1500 }, (_, i) => `k${i}=${i}`).join('&');
  assert.equal(Object.keys(qs.parse(many)).length, Object.keys(nodeQs.parse(many)).length);
  assert.equal(Object.keys(qs.parse(many)).length, 1000);
  // non-strings
  for (const v of [undefined, null, 1, {}, []]) assert.deepEqual(plain(qs.parse(v)), {});
});

test('stringify matches node', () => {
  const objs = [
    {}, { a: 1 }, { a: 'b c' }, { a: [1, 2, 3] }, { a: [] }, { a: [], b: 1 }, { a: '' }, { '': '' },
    { a: null, b: undefined, c: NaN, d: Infinity, e: true, f: false, g: 0, h: -1.5 }, { a: 10n }, { a: 1e21 }, { a: -1e22 },
    { a: {}, b: () => 1, c: Symbol.iterator ? 'sym' : '' }, { 'a b': 'c&d=e' }, { ü: 'é€😀' },
    { x: "!'()*-._~", y: '#$%&+,/:;=?@[]' }, { a: ['x', null, 'y'] }, { a: '\n\r\t' },
    { foo: 'bar', baz: ['qux', 'quux'], corge: '' }, { a: [[1, 2]] },
  ];
  for (const o of objs) {
    assert.equal(qs.stringify(o), nodeQs.stringify(o), nodeQs.stringify(o) + " " + Object.keys(o));
    assert.equal(qs.stringify(o, ';', ':'), nodeQs.stringify(o, ';', ':'));
    const enc = { encodeURIComponent: (s) => `<${s}>` };
    assert.equal(qs.stringify(o, null, null, enc), nodeQs.stringify(o, null, null, enc));
    assert.equal(qs.encode(o), nodeQs.encode(o));
  }
  for (const v of [null, undefined, 'str', 1, true]) assert.equal(qs.stringify(v), nodeQs.stringify(v));
  assert.throws(() => qs.stringify({ a: '\uD800' }), { code: 'ERR_INVALID_URI', name: 'URIError' });
});

test('escape/unescape/unescapeBuffer match node', () => {
  const strs = ['', 'abc', 'a b', 'ü', '€', '😀', "!'()*", '%', '%41', '%zz', '+', 'a+b', '%E4%BD%A0', '%E4%BD', '%', '%%41', 'x%4', 'ÿĀ'];
  for (const s of strs) {
    assert.equal(qs.escape(s), nodeQs.escape(s), `escape ${JSON.stringify(s)}`);
    assert.equal(qs.unescape(s), nodeQs.unescape(s), `unescape ${JSON.stringify(s)}`);
    assert.equal(qs.unescape(s, true), nodeQs.unescape(s, true));
    assert.deepEqual([...qs.unescapeBuffer(s)], [...nodeQs.unescapeBuffer(s)], `unescapeBuffer ${JSON.stringify(s)}`);
    assert.deepEqual([...qs.unescapeBuffer(s, true)], [...nodeQs.unescapeBuffer(s, true)]);
  }
  assert.equal(qs.escape(123), nodeQs.escape(123));
  assert.equal(qs.escape({ toString() { return 'a b'; } }), 'a%20b');
});

test('round trips', () => {
  const objs = [{ a: '1', b: ['2', '3'] }, { 'key with space': 'v&=x', ü: '€' }, { e: '' }];
  for (const o of objs) assert.deepEqual(plain(qs.parse(qs.stringify(o))), o);
});

test('overriding qs.escape / qs.unescape is respected', () => {
  const savedE = qs.escape; const savedU = qs.unescape;
  try {
    qs.escape = (s) => s.toUpperCase();
    assert.equal(qs.stringify({ a: 'b' }), 'A=B');
    qs.unescape = (s) => `[${s}]`;
    assert.deepEqual(plain(qs.parse('a=b')), { '[a]': '[b]' });
  } finally {
    qs.escape = savedE; qs.unescape = savedU;
  }
});

test('API surface', () => {
  for (const k of Object.keys(nodeQs)) assert.equal(typeof qs[k], typeof nodeQs[k], k);
  for (const k of ['parse', 'decode', 'stringify', 'encode', 'escape', 'unescape', 'unescapeBuffer']) {
    assert.equal(typeof named[k], 'function', k);
  }
  assert.equal(qs.decode, qs.parse);
  assert.equal(qs.encode, qs.stringify);
});
