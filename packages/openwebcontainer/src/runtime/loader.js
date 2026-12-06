// Module loading.
//
//  * CommonJS: our own `require()` — one `loadCjs` syscall resolves + reads a module,
//    the source is wrapped in Node's function wrapper and evaluated.
//  * ES modules: loaded natively by the browser with `import()`. The Service Worker serves
//    them from the VFS with specifiers rewritten by the kernel, so ESM keeps real semantics
//    (live bindings, cycles, top-level await). CJS imported from ESM goes through a facade
//    that calls `__owc_require`.
import { rt, sys, sysRaw, track, textDecoder } from './rt.js';
import process from './process-core.js';
import { getBuiltin, builtinNames, isBuiltin } from './builtins.js';
import { transformEsm } from './require-esm.js';
import { transformCjsAwaits } from './await-transform.js';

const wrapper = ['(function (exports, require, module, __filename, __dirname) { ', '\n});'];

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function nodeModulePaths(from) {
  const out = [];
  let cur = from;
  for (;;) {
    if (!cur.endsWith('/node_modules')) out.push((cur === '/' ? '' : cur) + '/node_modules');
    if (cur === '/') break;
    cur = dirname(cur);
  }
  return out;
}

export function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

export function fsUrl(path) {
  return `${rt.config.origin}${rt.config.vmBase}/fs${encodePath(path)}`;
}

export class Module {
  constructor(id = '', parent) {
    this.id = id;
    this.path = dirname(id);
    this.exports = {};
    this.filename = null;
    this.loaded = false;
    this.children = [];
    this.paths = [];
    this.parent = parent;
    if (parent && parent.children) parent.children.push(this);
  }

  require(id) {
    if (typeof id !== 'string') {
      const e = new TypeError(`The "id" argument must be of type string. Received ${typeof id}`);
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
    if (id === '') {
      const e = new TypeError("The argument 'id' must be a non-empty string. Received ''");
      e.code = 'ERR_INVALID_ARG_VALUE';
      throw e;
    }
    return Module._load(id, this, false);
  }

  _compile(content, filename) {
    // Code from loader hooks (tsx, babel, ...) hasn't been through the kernel's import() rewrite.
    if (this[kPrepared]) this[kPrepared] = false;
    else content = rewriteForEval(String(content));
    const fn = compileWrapper(content, filename);
    const dir = dirname(filename);
    const require = makeRequire(this);
    return fn.call(this.exports, this.exports, require, this, filename, dir);
  }
}

function compileWrapper(content, filename) {
  // AsyncLocalStorage propagation across await (see async-context.js).
  content = transformCjsAwaits(content);
  const code = wrapper[0] + content + wrapper[1] + '\n//# sourceURL=' + filename;
  try {
    return (0, eval)(code);
  } catch (e) {
    if (e instanceof SyntaxError) {
      e.message = `${e.message}\n    at ${filename}`;
      if (/import|export/.test(e.message) && /Cannot use import statement|Unexpected token 'export'/.test(e.message)) {
        e.message += '\n(This file uses ES module syntax but is being loaded as CommonJS. Rename it to .mjs or add "type": "module" to package.json.)';
      }
    }
    throw e;
  }
}

Module._cache = Object.create(null);
Module._pathCache = Object.create(null);
Module._extensions = Object.create(null);
Module.builtinModules = builtinNames;
Module.globalPaths = ['/usr/local/lib/node_modules'];
Module.wrapper = wrapper;
Module.wrap = (script) => wrapper[0] + script + wrapper[1];
Module._nodeModulePaths = nodeModulePaths;
Module.isBuiltin = (s) => isBuiltin(s);
Module.Module = Module;
Module.register = () => {};
Module.syncBuiltinESMExports = () => {};
Module.findSourceMap = () => undefined;
Module.SourceMap = class SourceMap {};
Module.enableCompileCache = () => ({ status: 0 });
Module.constants = { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } };
Module.runMain = () => {};
Module._preloadModules = () => {};
Module._initPaths = () => {};

// Handlers take Node's (module, filename) signature; the loader passes the already-read source as
// a third argument, but wrappers installed by loader hooks may call them without it.
const kPrepared = Symbol('owc.preparedSource');
function readSource(filename) {
  return loadSource(null, null, filename).source;
}
Module._extensions['.js'] = function (module, filename, source) {
  if (source === undefined) source = readSource(filename);
  module[kPrepared] = true;
  module._compile(source, filename);
};
Module._extensions['.cjs'] = Module._extensions['.js'];
Module._extensions['.json'] = function (module, filename, source) {
  if (source === undefined) source = textDecoder.decode(sysRaw('readFile', { path: filename }).bin);
  try {
    module.exports = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
  } catch (e) {
    e.message = `${filename}: ${e.message}`;
    throw e;
  }
};
Module._extensions['.node'] = function () {
  process.dlopen();
};

/** Resolve + read in one syscall. */
function loadSource(request, parentDir, absPath) {
  const args = absPath ? { path: absPath } : { spec: request, from: parentDir };
  const { value, bin } = sysRaw('loadCjs', args);
  return { path: value.path, format: value.format, source: value.format === 'builtin' || value.format === 'addon' ? null : textDecoder.decode(bin) };
}

function notFound(request, parent, err) {
  const stack = [];
  for (let m = parent; m && m.filename; m = m.parent) stack.push(m.filename);
  const e = new Error(`Cannot find module '${request}'${stack.length ? `\nRequire stack:\n- ${stack.join('\n- ')}` : ''}`);
  e.code = err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? err.code : 'MODULE_NOT_FOUND';
  if (err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') e.message = err.message;
  e.requireStack = stack;
  return e;
}

Module._resolveFilename = function (request, parent, isMain, options) {
  if (isBuiltin(request)) return request;
  const from = options?.paths?.[0] || (parent && parent.filename ? dirname(parent.filename) : process.cwd());
  try {
    const r = sys('resolve', { spec: request, from, mode: 'require' });
    return r.format === 'builtin' ? request : r.path;
  } catch (e) {
    throw notFound(request, parent, e);
  }
};

const ownResolveFilename = Module._resolveFilename;

/** Node's findLongestRegisteredExtension: '.ts', '.test.js', ... (falls back to '.js'). */
function registeredExtension(filename) {
  const base = filename.slice(filename.lastIndexOf('/') + 1);
  let idx = 0;
  let i;
  while ((i = base.indexOf('.', idx)) !== -1) {
    idx = i + 1;
    if (i === 0) continue; // dotfile
    const ext = base.slice(i);
    if (Object.prototype.hasOwnProperty.call(Module._extensions, ext)) return ext;
  }
  return '.js';
}

Module._load = function (request, parent, isMain, absPath) {
  if (!absPath && isBuiltin(request)) {
    const name = request.startsWith('node:') ? request.slice(5) : request;
    const b = getBuiltin(name);
    if (b !== undefined) return b;
    if (request.startsWith('node:')) {
      const e = new Error(`No such built-in module: ${request}`);
      e.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
      throw e;
    }
  }
  // Loader hooks (tsx, ts-node, @babel/register, ...) patch Module._resolveFilename: honour it.
  if (!absPath && Module._resolveFilename !== ownResolveFilename) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (isBuiltin(resolved) && !resolved.startsWith('/')) return Module._load(resolved, parent, isMain);
    absPath = resolved;
  }
  const parentDir = parent && parent.filename ? dirname(parent.filename) : process.cwd();
  const cacheKey = absPath ? null : parentDir + '\0' + request;
  let filename = absPath || (cacheKey && Module._pathCache[cacheKey]);
  if (filename && Module._cache[filename]) {
    const cached = Module._cache[filename];
    if (parent && parent.children && !parent.children.includes(cached)) parent.children.push(cached);
    return cached.exports;
  }
  let loaded;
  try {
    loaded = loadSource(request, parentDir, absPath);
  } catch (e) {
    throw notFound(request, parent, e);
  }
  if (loaded.format === 'builtin') return getBuiltin(loaded.path);
  filename = loaded.path;
  if (cacheKey) Module._pathCache[cacheKey] = filename;
  const cached = Module._cache[filename];
  if (cached) return cached.exports;
  if (loaded.format === 'module') return requireEsm(filename, loaded.source, parent);
  if (loaded.format === 'addon') process.dlopen();
  if (loaded.format === 'wasm') {
    const e = new Error(`Cannot require WebAssembly module ${filename}`);
    e.code = 'ERR_UNKNOWN_FILE_EXTENSION';
    throw e;
  }
  const module = new Module(filename, parent);
  module.filename = filename;
  module.paths = nodeModulePaths(dirname(filename));
  if (isMain) {
    process.mainModule = module;
    module.id = '.';
    mainModule = module;
  }
  Module._cache[filename] = module;
  let ok = false;
  try {
    const ext = loaded.format === 'json' ? '.json' : registeredExtension(filename);
    const handler = Module._extensions[ext] || Module._extensions['.js'];
    handler(module, filename, loaded.source);
    ok = true;
  } finally {
    if (!ok) delete Module._cache[filename];
  }
  module.loaded = true;
  return module.exports;
};

let mainModule = null;

// ------------------------------------------------------------------ require(esm)
const esmNamespaces = new Map(); // filename -> module namespace object (ESM loaded via require)
const cjsNamespaces = new WeakMap(); // module.exports -> namespace (CJS imported by a required ESM)

function newNamespace() {
  const ns = Object.create(null);
  Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
  return ns;
}

/** Module namespace for a CommonJS module seen from ESM: default = module.exports + named keys. */
function cjsNamespace(exports) {
  const key = exports !== null && (typeof exports === 'object' || typeof exports === 'function') ? exports : null;
  if (key && cjsNamespaces.has(key)) return cjsNamespaces.get(key);
  const ns = newNamespace();
  const names = key ? Object.keys(exports).filter((k) => k !== 'default') : [];
  for (const k of ['default', ...names].sort()) {
    Object.defineProperty(ns, k, { enumerable: true, get: k === 'default' ? () => exports : () => exports[k] });
  }
  Object.preventExtensions(ns);
  if (key) cjsNamespaces.set(key, ns);
  return ns;
}

function builtinNamespace(name) {
  return cjsNamespace(getBuiltin(name.startsWith('node:') ? name.slice(5) : name));
}

/** Sort a namespace's keys (ES namespaces are ordered by code unit) and lock it. */
function finishNamespace(ns, hasDefault) {
  const entries = Object.keys(ns).map((k) => [k, Object.getOwnPropertyDescriptor(ns, k)]);
  if (hasDefault && !entries.some(([k]) => k === '__esModule')) entries.push(['__esModule', { value: true, enumerable: true }]);
  for (const [k] of entries) delete ns[k];
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, d] of entries) Object.defineProperty(ns, k, { ...d, configurable: false, ...('value' in d ? { writable: false } : {}) });
  Object.preventExtensions(ns);
}

function requireEsm(filename, source, parent) {
  const module = new Module(filename, parent);
  module.filename = filename;
  module.paths = nodeModulePaths(dirname(filename));
  const ns = newNamespace();
  module.exports = ns;
  Module._cache[filename] = module;
  esmNamespaces.set(filename, ns);
  let ok = false;
  try {
    const { code, hasDefault } = transformEsm(source, filename);
    const fn = (0, eval)(code + '\n//# sourceURL=file://' + encodePath(filename));
    const dir = dirname(filename);
    const dep = (spec, attrs) => esmDependency(spec, attrs, filename, module);
    // getters for own exports are defined first; sorting happens once dependencies are known
    fn.call(undefined, ns, dep, globalThis.__owc_import, makeMeta({ url: fsUrl(filename) }), filename, dir);
    finishNamespace(ns, hasDefault);
    ok = true;
  } finally {
    if (!ok) {
      delete Module._cache[filename];
      esmNamespaces.delete(filename);
    }
  }
  module.loaded = true;
  // `export { x as 'module.exports' }` customizes what require() returns.
  if (Object.prototype.hasOwnProperty.call(ns, 'module.exports')) module.exports = ns['module.exports'];
  return module.exports;
}

/** Synchronously load an import of a require()d ES module (ESM resolution, `import` conditions). */
function esmDependency(spec, attrs, filename, module) {
  if (isBuiltin(spec)) return builtinNamespace(spec);
  let r;
  try {
    r = sys('resolve', { spec, from: dirname(filename), mode: 'import' });
  } catch (e) {
    const err = new Error(e.code === 'MODULE_NOT_FOUND' ? `Cannot find ${/^[./]/.test(spec) ? 'module' : 'package'} '${spec}' imported from ${filename}` : e.message);
    err.code = e.code === 'MODULE_NOT_FOUND' ? 'ERR_MODULE_NOT_FOUND' : e.code;
    throw err;
  }
  if (r.format === 'builtin') return builtinNamespace(r.path);
  if (r.format === 'json' || r.path.endsWith('.json')) {
    if (!attrs || attrs.type !== 'json') {
      const e = new TypeError(`Module "file://${r.path}" needs an import attribute of "type: json"`);
      e.code = 'ERR_IMPORT_ATTRIBUTE_MISSING';
      throw e;
    }
    const ns = newNamespace();
    const value = Module._load(r.path, module, false, r.path);
    Object.defineProperty(ns, 'default', { enumerable: true, value });
    return ns;
  }
  const exports = Module._load(r.path, module, false, r.path);
  return esmNamespaces.get(r.path) || cjsNamespace(exports);
}

export function makeRequire(module) {
  const require = (id) => module.require(id);
  require.resolve = (request, options) => Module._resolveFilename(request, module, false, options);
  require.resolve.paths = (request) => (isBuiltin(request) ? null : nodeModulePaths(module.filename ? dirname(module.filename) : process.cwd()));
  require.cache = Module._cache;
  require.extensions = Module._extensions;
  Object.defineProperty(require, 'main', { get: () => mainModule ?? undefined, enumerable: true });
  return require;
}

Module.createRequire = function (filename) {
  let f = String(filename instanceof URL ? decodeURIComponent(filename.pathname) : filename);
  if (f.startsWith('file://')) f = decodeURIComponent(new URL(f).pathname);
  const m = new Module(f, null);
  m.filename = f.endsWith('/') ? f + '[eval]' : f;
  m.paths = nodeModulePaths(dirname(m.filename));
  return makeRequire(m);
};

// ---------------------------------------------------------------------------
// ESM bridge (globals used by kernel-rewritten module sources)
// ---------------------------------------------------------------------------

function referrerToDir(referrer) {
  if (!referrer) return process.cwd();
  const s = String(referrer);
  const base = rt.config.origin + rt.config.vmBase + '/fs';
  if (s.startsWith(base)) return dirname(decodeURIComponent(s.slice(base.length).split('?')[0]));
  if (s.startsWith('file://')) return dirname(decodeURIComponent(new URL(s).pathname));
  if (s.startsWith('/')) return dirname(s);
  return process.cwd();
}

export function urlToPath(u) {
  const base = rt.config.origin + rt.config.vmBase + '/fs';
  if (u.startsWith(base)) return decodeURIComponent(u.slice(base.length).split('?')[0]);
  return u;
}

function builtinUrl(name) {
  return `${rt.config.origin}${rt.config.vmBase}/builtin/${name}`;
}

export function importModule(spec, referrer) {
  if (typeof spec !== 'string') spec = String(spec);
  if (isBuiltin(spec)) {
    const name = spec.startsWith('node:') ? spec.slice(5) : spec;
    return track(import(/* @vite-ignore */ builtinUrl(name)));
  }
  const from = referrerToDir(referrer);
  // file: URLs and relative/absolute specifiers may carry a query (cache busting, e.g.
  // SvelteKit's `svelte.config.js?ts=…`): resolve the path, keep the query on the module URL so a
  // different query gives a fresh module instance, like Node.
  let suffix = '';
  if (spec.startsWith('file:')) {
    const u = new URL(spec);
    spec = decodeURIComponent(u.pathname);
    suffix = u.search;
  } else if (/^\.{0,2}\//.test(spec)) {
    const i = spec.search(/[?#]/);
    if (i >= 0) {
      suffix = spec.slice(i).split('#')[0];
      spec = spec.slice(0, i);
    }
  }
  let r;
  try {
    r = sys('resolve', { spec, from, mode: 'import' });
  } catch (e) {
    const err = new Error(e.code === 'MODULE_NOT_FOUND' ? `Cannot find ${/^[./]/.test(spec) ? 'module' : 'package'} '${spec}' imported from ${from}` : e.message);
    err.code = e.code === 'MODULE_NOT_FOUND' ? 'ERR_MODULE_NOT_FOUND' : e.code;
    return Promise.reject(err);
  }
  if (r.format === 'builtin') return track(import(/* @vite-ignore */ builtinUrl(r.path)));
  return track(import(/* @vite-ignore */ fsUrl(r.path) + suffix));
}

const metaCache = new WeakMap();
export function makeMeta(meta) {
  let m = metaCache.get(meta);
  if (m) return m;
  const path = urlToPath(meta.url);
  const url = 'file://' + encodePath(path);
  m = {
    url,
    filename: path,
    dirname: dirname(path),
    resolve(spec, parent) {
      if (isBuiltin(spec)) return spec.startsWith('node:') ? spec : 'node:' + spec;
      const from = parent ? referrerToDir(String(parent)) : dirname(path);
      const r = sys('resolve', { spec, from, mode: 'import' });
      return r.format === 'builtin' ? 'node:' + r.path : 'file://' + encodePath(r.path);
    },
  };
  metaCache.set(meta, m);
  return m;
}

export function installEsmBridge() {
  globalThis.__owc_require = (path) => Module._load(path, null, false, path);
  globalThis.__owc_builtin = (name) => getBuiltin(name);
  globalThis.__owc_import = (referrer, spec) => importModule(spec, referrer);
  globalThis.__owc_meta = makeMeta;
}

export function runMainCjs(path) {
  return Module._load(path, null, true, path);
}

export function runMainEsm(path) {
  return track(import(/* @vite-ignore */ fsUrl(path)));
}

/** Apply the kernel's CJS rewrite (dynamic import() -> __owc_import) to ad-hoc code. */
export function rewriteForEval(code) {
  if (!/\bimport\s*\(/.test(code)) return code;
  try {
    return textDecoder.decode(sysRaw('rewriteCjs', {}, new TextEncoder().encode(code)).bin);
  } catch {
    return code;
  }
}

export function evalCjs(code, filename = '[eval]') {
  code = transformCjsAwaits(rewriteForEval(code));
  const cwd = process.cwd();
  const m = new Module(filename, null);
  m.filename = (cwd === '/' ? '' : cwd) + '/' + filename;
  m.paths = nodeModulePaths(cwd);
  mainModule = m;
  const require = makeRequire(m);
  const fn = (0, eval)(`(function (exports, require, module, __filename, __dirname) { return eval(${JSON.stringify(code)}); })`);
  return fn.call(m.exports, m.exports, require, m, filename, '.');
}

export default Module;
