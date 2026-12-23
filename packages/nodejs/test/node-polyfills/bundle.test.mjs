// Every polyfill must bundle for the browser without Node built-ins, and must
// load and work in a bare realm that has only web-worker style globals (no
// `process`, no `require`, no `Buffer`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../../src/node');

const modules = [
  'path', 'util', 'util-types', 'assert', 'assert-strict', 'url', 'querystring', 'os', 'events',
  'readline', 'readline-promises', 'diagnostics_channel', 'async_hooks', 'punycode', 'constants',
];

function workerLikeContext() {
  const g = {
    TextEncoder, TextDecoder, URL, URLSearchParams, queueMicrotask, setTimeout, clearTimeout,
    setInterval, clearInterval, structuredClone, AbortController, AbortSignal, EventTarget, Event,
    performance, crypto, console, navigator: { hardwareConcurrency: 8, userAgent: 'test' },
  };
  g.self = g;
  return vm.createContext(g);
}

for (const name of modules) {
  test(`bundle + load in worker-like realm: ${name}`, async () => {
    const entry = path.join(srcDir, `${name}.js`);
    const esm = await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'silent',
    });
    const code = esm.outputFiles[0].text;
    assert.doesNotMatch(code, /\brequire\(\s*["'`]/, 'no require() calls');
    assert.doesNotMatch(code, /from\s+["'](node:)?(fs|path|util|events|buffer|os|url|stream)["']/, 'no node built-in imports');

    const iife = await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'iife', globalName: '__mod', platform: 'browser',
      write: false, logLevel: 'silent',
    });
    const ctx = workerLikeContext();
    vm.runInContext(`${iife.outputFiles[0].text}\nthis.__mod = __mod;`, ctx);
    const mod = ctx.__mod;
    assert.ok(mod.default !== undefined && mod.default !== null, 'has default export');
    const def = mod.default;
    const defKeys = Object.keys(def).filter((k) => k !== 'default');
    assert.ok(defKeys.length > 0 || typeof def === 'function', 'default export has members');
  });
}

test('util works in a realm without process/Buffer', async () => {
  const iife = await esbuild.build({
    entryPoints: [path.join(srcDir, 'util.js')], bundle: true, format: 'iife', globalName: '__util',
    platform: 'browser', write: false, logLevel: 'silent',
  });
  const ctx = workerLikeContext();
  vm.runInContext(`${iife.outputFiles[0].text}
    const u = __util.default;
    this.results = {
      obj: u.inspect({ a: 1, b: [1, 2, { c: new Map([[1, 2]]) }], d: new Error('x').message }),
      fmt: u.format('%s=%d %j', 'k', 5, { z: 1 }),
      cls: u.inspect(new (class Foo { constructor() { this.x = 1; } })()),
      dbg: u.debuglog('x').enabled,
      parsed: JSON.stringify(u.parseArgs({ args: ['-a'], options: { a: { type: 'boolean', short: 'a' } } }).values),
      noArgs: JSON.stringify(u.parseArgs({ options: {} })),
    };
    let warned = 0;
    console.warn = () => { warned++; };
    const dep = u.deprecate(() => 1, 'gone');
    dep(); dep();
    this.results.warned = warned;
  `, ctx);
  assert.deepEqual({ ...ctx.results }, {
    obj: "{ a: 1, b: [ 1, 2, { c: [Map] } ], d: 'x' }",
    fmt: 'k=5 {"z":1}',
    cls: 'Foo { x: 1 }',
    dbg: false,
    parsed: '{"a":true}',
    noArgs: '{"values":{},"positionals":[]}',
    warned: 1,
  });
});
