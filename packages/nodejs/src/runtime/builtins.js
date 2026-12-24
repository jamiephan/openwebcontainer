// Registry of Node.js builtin modules available to programs in the container.
import assert from '../node/assert.js';
import assertStrict from '../node/assert-strict.js';
import async_hooks from '../node/async_hooks.js';
import buffer from '../node/buffer.js';
import child_process from '../node/child_process.js';
import constants from '../node/constants.js';
import crypto from '../node/crypto.js';
import diagnostics_channel from '../node/diagnostics_channel.js';
import dns from '../node/dns.js';
import events from '../node/events.js';
import fs from '../node/fs.js';
import http from '../node/http.js';
import https from '../node/https.js';
import net from '../node/net.js';
import os from '../node/os.js';
import path from '../node/path.js';
import punycode from '../node/punycode.js';
import querystring from '../node/querystring.js';
import readline from '../node/readline.js';
import readlinePromises from '../node/readline-promises.js';
import stream, { promises as streamPromises, web as streamWeb, consumers as streamConsumers } from '../node/stream.js';
import tls from '../node/tls.js';
import url from '../node/url.js';
import util from '../node/util.js';
import utilTypes from '../node/util-types.js';
import zlib from '../node/zlib.js';
import { StringDecoder } from 'string_decoder';
import timers from './timers.js';
import process from './process-core.js';
import nodeTest from '../node/test.js';
import { tty, vm, perf_hooks, v8, inspector, cluster, dgram, http2, trace_events, domain, Console } from '../node/misc.js';
import worker_threads from '../node/worker_threads.js';
import wasi from '../node/wasi.js';
import sqlite, { configureSqlite } from '../node/sqlite.js';
import owcHost from './host.js';
import { hostSysRaw } from './rt.js';

// node:sqlite loads its wasm on the first database open: the kernel worker fetches it (once) and the
// worker compiles it synchronously, which workers allow at any size.
configureSqlite({
  loadModule: () => new WebAssembly.Module(hostSysRaw('loadAsset', { name: 'sqlite3.wasm' }).bin),
  fs,
  cwd: () => process.cwd(),
});

// node:sea — a container is never a single-executable application.
const notSea = () => {
  const e = new Error('Operation cannot be invoked when not in a single-executable application');
  e.code = 'ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION';
  throw e;
};
const sea = { isSea: () => false, getAsset: notSea, getRawAsset: notSea, getAssetAsBlob: notSea, getAssetKeys: notSea };

const lazy = {
  module: () => globalThis.__owc_Module,
  console: () => {
    const c = globalThis.console;
    if (!c.Console) c.Console = Console;
    return c;
  },
  repl: () => globalThis.__owc_repl,
};

const table = {
  assert,
  'assert/strict': assertStrict,
  async_hooks,
  buffer,
  child_process,
  cluster,
  constants,
  crypto,
  dgram,
  diagnostics_channel,
  dns,
  'dns/promises': dns.promises,
  domain,
  events,
  fs,
  'fs/promises': fs.promises,
  http,
  http2,
  https,
  inspector,
  'inspector/promises': inspector,
  net,
  os,
  path,
  'path/posix': path.posix || path,
  'path/win32': path.win32 || path,
  perf_hooks,
  process,
  punycode,
  querystring,
  readline,
  'readline/promises': readlinePromises,
  stream,
  'stream/consumers': streamConsumers,
  'stream/promises': streamPromises,
  'stream/web': streamWeb,
  string_decoder: { StringDecoder },
  sys: util,
  timers,
  'timers/promises': timers.promises,
  tls,
  trace_events,
  tty,
  url,
  util,
  'util/types': utilTypes,
  v8,
  vm,
  wasi,
  worker_threads,
  zlib,
  test: nodeTest,
  sea,
  sqlite,
  'owc:host': owcHost,
};

// Internal: resolvable, but not listed among Node's builtins.
const internal = new Set(['owc:host']);
const prefixOnly = new Set(['test', 'sqlite', 'test/reporters', 'sea']);

// Node 26 lists the node:-only builtins too, prefixed, after the others.
export const builtinNames = [
  ...[...Object.keys(table), 'console', 'module', 'repl'].filter((n) => !prefixOnly.has(n) && !internal.has(n)).sort(),
  ...Object.keys(table).filter((n) => prefixOnly.has(n)).sort().map((n) => 'node:' + n),
];

const cache = new Map();

export function getBuiltin(name) {
  if (name.startsWith('node:')) name = name.slice(5);
  if (cache.has(name)) return cache.get(name);
  let v;
  if (name in lazy) v = lazy[name]();
  else v = table[name];
  if (v !== undefined && !(name in lazy)) cache.set(name, v);
  return v;
}

export function isBuiltin(spec) {
  if (typeof spec !== 'string') return false;
  if (spec.startsWith('node:')) {
    const n = spec.slice(5);
    return n in table || n in lazy;
  }
  return (spec in table || spec in lazy) && !prefixOnly.has(spec);
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const SKIP = new Set(['prototype', 'length', 'name', 'arguments', 'caller', 'default']);

/** Export names for the ESM facades the kernel generates (`import { readFile } from 'fs'`). */
export function builtinExportNames() {
  const out = {};
  for (const n of [...Object.keys(table), ...Object.keys(lazy)]) {
    let v;
    try {
      v = getBuiltin(n);
    } catch {
      continue;
    }
    if (v === null || v === undefined || (typeof v !== 'object' && typeof v !== 'function')) {
      out[n] = [];
      continue;
    }
    const names = new Set();
    let o = v;
    for (let depth = 0; o && o !== Object.prototype && o !== Function.prototype && depth < 3; depth++) {
      for (const k of Object.getOwnPropertyNames(o)) if (IDENT.test(k) && !SKIP.has(k)) names.add(k);
      if (typeof v === 'function') break;
      o = Object.getPrototypeOf(o);
      if (o && o.constructor && o.constructor.name === 'EventEmitter') break;
    }
    out[n] = [...names];
  }
  return out;
}
