import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodePath from 'node:path';
import path, * as named from '../../src/node/path.js';

const P = nodePath.posix;

const samples = [
  '', '.', '..', '/', '//', '///', '/a', '//a', '///a', 'a', 'a/', 'a//', '/a/', '/a//',
  'a/b', 'a/b/', '/a/b', '/a/b/', 'a/b/c', '/a/b/c', './a', '../a', 'a/./b', 'a/../b',
  'a/b/../../..', '/a/b/../../..', '/..', '/../..', '../..', '../../a', './', './/',
  'a/.', 'a/..', '/a/.', '/a/..', 'a/b/./', 'foo.txt', '.bashrc', '.bashrc.bak', 'a.b.c',
  'file.', 'file..', '.file.', '..file', '/foo/bar/baz/asdf/quux.html', '/foo/bar/baz/asdf/quux',
  'foo/bar.js/', '/x/y.tar.gz', '...', '/...', 'a/...', '.../a', '/a/b/c/../../d/./e',
  'node_modules/.bin', '/a b/c d', 'ü/é.txt', '/a/b.c/d', 'a/b.c/', '/.', '/./', '/a/./',
  '..a', 'a..', 'a/..b', 'a/b..', '././.', '../.', './..', '//a//b//', 'a\\b', '/a\\b/c',
  '.x', '/.x', 'a/.x', 'a/.x/', '..x/', 'x.', '/x.', '/.x.', 'C:\\foo', 'C:/foo', '#a/?b',
];

const suffixes = [undefined, '', '.js', 'js', '.txt', 'x', 'a', '.', '..', 'quux.html', '.html', 'c', 'b/', '/'];

test('normalize/dirname/basename/extname/isAbsolute/parse match node', () => {
  for (const s of samples) {
    for (const fn of ['normalize', 'dirname', 'basename', 'extname', 'isAbsolute', 'parse', 'toNamespacedPath']) {
      assert.deepEqual(path[fn](s), P[fn](s), `${fn}(${JSON.stringify(s)})`);
    }
    for (const suf of suffixes) {
      assert.equal(path.basename(s, suf), P.basename(s, suf), `basename(${JSON.stringify(s)}, ${JSON.stringify(suf)})`);
    }
  }
});

test('parse/format round trip and format objects', () => {
  for (const s of samples) {
    assert.equal(path.format(path.parse(s)), P.format(P.parse(s)), s);
  }
  const objs = [
    {}, { root: '/' }, { dir: '/a' }, { dir: '/a', base: 'b.js' }, { root: '/', base: 'x' },
    { root: '/', dir: '/', base: 'x' }, { name: 'x', ext: '.js' }, { name: 'x', ext: 'js' },
    { dir: 'a', name: 'b', ext: '.c' }, { base: 'b', name: 'n', ext: '.e' }, { root: '/r/', name: 'x' },
    { dir: '/home/u/dir', base: 'file.txt' }, { ext: '.e' }, { name: 'n' }, { root: '', dir: '', base: '' },
  ];
  for (const o of objs) assert.equal(path.format(o), P.format(o), JSON.stringify(o));
  assert.throws(() => path.format(null), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('join matches node', () => {
  const groups = [
    [], [''], ['', ''], ['.'], ['a', 'b'], ['/a', 'b'], ['a', '/b'], ['/a/', '/b/'], ['a', '..', '..'],
    ['', 'a'], ['a', ''], ['/', '..'], ['.', '.', '.'], ['a', 'b', '..', 'c'], ['/foo', 'bar', 'baz/asdf', 'quux', '..'],
    ['//a', 'b'], ['', '/'], ['', '', '/foo'], ['foo/', ''], ['./', '..', '/x'], ['..', '..', 'a'], [' ', 'x'],
  ];
  for (const g of groups) assert.equal(path.join(...g), P.join(...g), JSON.stringify(g));
  for (const a of samples) for (const b of samples.slice(0, 30)) {
    assert.equal(path.join(a, b), P.join(a, b), JSON.stringify([a, b]));
  }
  assert.throws(() => path.join('a', 1), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('resolve and relative match node with process.cwd()', () => {
  // Our implementation reads globalThis.process.cwd(), which here is the real cwd.
  for (const a of samples) {
    assert.equal(path.resolve(a), P.resolve(a), `resolve(${JSON.stringify(a)})`);
    for (const b of samples.slice(0, 40)) {
      assert.equal(path.resolve(a, b), P.resolve(a, b), JSON.stringify([a, b]));
      assert.equal(path.relative(a, b), P.relative(a, b), `relative ${JSON.stringify([a, b])}`);
    }
  }
  assert.equal(path.resolve(), P.resolve());
  assert.equal(path.resolve('/foo/bar', './baz'), '/foo/bar/baz');
  assert.equal(path.resolve('/foo/bar', '/tmp/file/'), '/tmp/file');
  const rel = [
    ['/data/orandea/test/aaa', '/data/orandea/impl/bbb'], ['/a/b', '/a/b/c'], ['/a/b/c', '/a/b'], ['/', '/a'],
    ['/a', '/'], ['/foo/bar', '/foo/barbaz'], ['/foo/barbaz', '/foo/bar'], ['/page1/page2/foo', '/'],
    ['/baz-quux', '/baz'], ['/baz', '/baz-quux'], ['/a/b/c', '/x/y/z'], ['/a//b', '/a/b/c'],
  ];
  for (const [a, b] of rel) assert.equal(path.relative(a, b), P.relative(a, b), `${a} -> ${b}`);
});

test('resolve falls back to "/" without process', () => {
  const saved = globalThis.process;
  try {
    globalThis.process = undefined;
    assert.equal(path.resolve('a'), '/a');
    assert.equal(path.resolve(), '/');
  } finally {
    globalThis.process = saved;
  }
});

test('structure: sep, delimiter, posix, win32, named exports', () => {
  assert.equal(path.sep, '/');
  assert.equal(path.delimiter, ':');
  assert.equal(path.posix, path);
  assert.equal(path.posix.posix, path);
  assert.equal(path.win32.sep, '\\');
  assert.equal(path.win32.delimiter, ';');
  assert.equal(path.win32.win32, path.win32);
  for (const k of Object.keys(P)) {
    if (k === '_makeLong') continue;
    assert.ok(k in path, `missing ${k}`);
  }
  for (const k of ['resolve', 'normalize', 'join', 'relative', 'dirname', 'basename', 'extname', 'isAbsolute', 'parse', 'format', 'sep', 'delimiter', 'posix', 'win32', 'toNamespacedPath', 'matchesGlob']) {
    assert.equal(named[k], path[k], k);
  }
});

test('argument validation', () => {
  for (const fn of ['normalize', 'dirname', 'basename', 'extname', 'isAbsolute', 'parse', 'resolve']) {
    assert.throws(() => path[fn](null), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' }, fn);
    assert.throws(() => path[fn](42), { code: 'ERR_INVALID_ARG_TYPE' }, fn);
  }
  assert.throws(() => path.relative('a', null), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => path.basename('a', 1), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('matchesGlob basics', () => {
  const cases = [
    ['/a/b/c.js', '/a/**/*.js', true], ['/a/c.js', '/a/**/*.js', true], ['/a/b/c.ts', '/a/**/*.js', false],
    ['a.js', '*.js', true], ['a/b.js', '*.js', false], ['abc', 'a?c', true], ['abc', 'a[bx]c', true],
    ['abc', 'a[!b]c', false], ['x.ts', '*.{js,ts}', true], ['x.md', '*.{js,ts}', false],
  ];
  for (const [p, g, want] of cases) {
    assert.equal(path.matchesGlob(p, g), want, `${p} ~ ${g}`);
    if (typeof P.matchesGlob === 'function') {
      assert.equal(path.matchesGlob(p, g), P.matchesGlob(p, g), `node ${p} ~ ${g}`);
    }
  }
});
