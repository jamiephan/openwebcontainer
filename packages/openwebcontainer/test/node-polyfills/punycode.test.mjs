import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import punycode, * as named from '../../src/node/punycode.js';

process.removeAllListeners('warning');
process.on('warning', () => {});
const require = createRequire(import.meta.url);
const nodePunycode = require('node:punycode');

const strings = [
  '', 'abc', 'mañana', 'bücher', '例子', '测试', 'ü', 'ÉXAMPLE', 'Bahnhof', '😀', 'a😀b', 'ليهمابتكلموشعربي؟',
  '他们为什么不说中文', 'Pročprostěnemluvíčesky', 'почемужеонинеговорятпорусски', 'PorquénopuedensimplementehablarenEspañol',
  '3年B組金八先生', '安室奈美恵-with-SUPER-MONKEYS', 'Hello-Another-Way-それぞれの場所', 'MajiでKoiする5秒前', '-> $1.00 <-',
  'a-b-c', '-abc', 'abc-', 'ÿ', 'Ā', '￿', '\u{10FFFF}',
];
const domains = [
  'example.com', 'mañana.com', 'bücher.de', '例子.测试', 'xn--maana-pta.com', 'xn--bcher-kva.de', 'user@bücher.de',
  'a。b．c｡d', 'MAÑANA.COM', '', 'xn--', 'foo.xn--ls8h', 'ab--c.com', '☃-⌘.com',
];

test('encode/decode match node punycode', () => {
  for (const s of strings) {
    const enc = punycode.encode(s);
    assert.equal(enc, nodePunycode.encode(s), `encode ${s}`);
    assert.equal(punycode.decode(enc), nodePunycode.decode(enc), `decode ${enc}`);
    assert.equal(punycode.decode(enc), s);
  }
  for (const bad of ['\x81-', 'abc-9999999999', 'ZZZZZZZZZZZZ']) {
    let theirs, ours;
    try { nodePunycode.decode(bad); } catch (e) { theirs = e; }
    try { punycode.decode(bad); } catch (e) { ours = e; }
    assert.equal(ours?.message, theirs?.message, bad);
  }
});

test('toASCII/toUnicode match node punycode', () => {
  for (const d of domains) {
    assert.equal(punycode.toASCII(d), nodePunycode.toASCII(d), `toASCII ${d}`);
    let theirs, ours;
    try { theirs = nodePunycode.toUnicode(d); } catch (e) { theirs = e.message; }
    try { ours = punycode.toUnicode(d); } catch (e) { ours = e.message; }
    assert.equal(ours, theirs, `toUnicode ${d}`);
  }
});

test('ucs2 and version', () => {
  for (const s of strings.concat(['\uD800', '\uDC00x', '\uD800\uD800'])) {
    assert.deepEqual(punycode.ucs2.decode(s), nodePunycode.ucs2.decode(s));
    assert.equal(punycode.ucs2.encode(punycode.ucs2.decode(s)), nodePunycode.ucs2.encode(nodePunycode.ucs2.decode(s)));
  }
  assert.equal(punycode.version, nodePunycode.version);
  for (const k of Object.keys(nodePunycode)) {
    assert.ok(k in punycode, k);
    assert.equal(named[k], punycode[k]);
  }
});
