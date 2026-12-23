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
import { isTypeScriptFile, typeScriptMode, stripModuleTypes, stripTypeScriptTypes } from './typescript.js';
import { SourceMap } from './source-map.js';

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
Module.SourceMap = SourceMap;
Module.enableCompileCache = () => ({ status: 0 });
Module.constants = { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } };
Module.runMain = () => {};
Module._preloadModules = () => {};
Module._initPaths = () => {};
Module.stripTypeScriptTypes = stripTypeScriptTypes;
Module.flushCompileCache = () => {};
Module.getCompileCacheDir = () => undefined;
Module.getSourceMapsSupport = () => ({ enabled: !!process.sourceMapsEnabled, nodeModules: false, generatedCode: false });
Module.setSourceMapsSupport = (enabled) => process.setSourceMapsEnabled(enabled);
Module._resolveLookupPaths = (request, parent) => {
  if (isBuiltin(request)) return null;
  if (/^\.\.?(\/|$)/.test(request)) return [parent?.filename ? dirname(parent.filename) : process.cwd()];
  return [...nodeModulePaths(parent?.filename ? dirname(parent.filename) : process.cwd()), ...Module.globalPaths];
};
Module._findPath = (request, paths = [process.cwd()]) => {
  for (const from of paths) {
    try {
      const r = sys('resolve', { spec: request.startsWith('/') || /^\.\.?(\/|$)/.test(request) ? request : './' + request, from, mode: 'require' });
      if (r.format !== 'builtin') return r.path;
    } catch {}
  }
  return false;
};

/** module.findPackageJSON(specifier[, base]) (Node 23.2+): path of the governing package.json. */
Module.findPackageJSON = function (specifier, base) {
  const toPath = (u) => {
    const s = String(u instanceof URL ? u.href : u);
    return s.startsWith('file:') ? decodeURIComponent(new URL(s).pathname) : s;
  };
  const spec = toPath(specifier);
  const baseDir = base !== undefined ? dirname(toPath(base)) : process.cwd();
  const relative = /^\.\.?(\/|$)/.test(spec);
  if (relative && base === undefined) {
    const e = new TypeError('The "base" argument must be of type string or an instance of URL when "specifier" is relative.');
    e.code = 'ERR_INVALID_ARG_TYPE';
    throw e;
  }
  let start;
  if (spec.startsWith('/') || relative) {
    const p = spec.startsWith('/') ? spec : (baseDir === '/' ? '' : baseDir) + '/' + spec;
    let st;
    try {
      st = sys('stat', { path: p });
    } catch {
      const e = new Error(`Cannot find module '${p}' imported from ${base !== undefined ? toPath(base) : process.cwd()}`);
      e.code = 'ERR_MODULE_NOT_FOUND';
      throw e;
    }
    start = (st.mode & 0o170000) === 0o040000 ? p : dirname(p);
  } else {
    if (isBuiltin(spec)) return undefined;
    const r = sys('resolve', { spec, from: baseDir, mode: 'import' });
    // A bare specifier names a package: its root package.json.
    const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(r.path);
    if (m && sys('exists', { path: m[1] + '/package.json' })) return m[1] + '/package.json';
    start = dirname(r.path);
  }
  for (let d = start; ; d = dirname(d)) {
    const pj = (d === '/' ? '' : d) + '/package.json';
    if (sys('exists', { path: pj })) return pj;
    if (d === '/') return undefined;
  }
};

// ------------------------------------------------------------------ module.registerHooks
// Synchronous resolve/load customization hooks (Node 23.5+). Applied to require() (and so to
// CommonJS loaded from ESM); static ES module imports are resolved by the kernel and the
// browser, so they do not pass through these hooks.
const moduleHooks = [];
class ModuleHooks {
  constructor(resolve, load) {
    this.resolve = resolve;
    this.load = load;
    moduleHooks.push(this);
  }

  deregister() {
    const i = moduleHooks.indexOf(this);
    if (i >= 0) moduleHooks.splice(i, 1);
  }
}
if (Symbol.dispose) ModuleHooks.prototype[Symbol.dispose] = ModuleHooks.prototype.deregister;
Module.registerHooks = function registerHooks(hooks) {
  const { resolve, load } = hooks ?? {};
  for (const [fn, name] of [[resolve, 'hooks.resolve'], [load, 'hooks.load']]) {
    if (fn !== undefined && typeof fn !== 'function') {
      const e = new TypeError(`The "${name}" property must be of type function. Received ${typeof fn}`);
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
  }
  return new ModuleHooks(resolve, load);
};

function invalidReturn(expected, name, prop, value) {
  const e = new TypeError(`Expected ${expected} to be returned for the "${prop}" from the "${name}" hook but got ${typeof value}.`);
  e.code = 'ERR_INVALID_RETURN_PROPERTY_VALUE';
  return e;
}

/** Node's buildHooks: last registered runs first; a hook that skips `next` must shortCircuit. */
function runHookChain(name, defaultStep, arg0, context) {
  const hooks = moduleHooks.filter((h) => h[name]);
  let lastRun = hooks.length;
  const wrap = (index, fn, next) =>
    function nextStep(arg, ctx) {
      lastRun = index;
      if (ctx && ctx !== context) Object.assign(context, ctx);
      const result = fn(arg, context, next);
      if (result === null || typeof result !== 'object') throw invalidReturn('an object', name, 'result', result);
      if (lastRun > 0 && lastRun === index && !result.shortCircuit) throw invalidReturn('true', name, 'shortCircuit', result.shortCircuit);
      return result;
    };
  let step = wrap(0, defaultStep);
  hooks.forEach((h, i) => (step = wrap(i + 1, h[name], step)));
  return step(arg0, context);
}

const fileUrlOf = (p) => 'file://' + encodePath(p);
const pathOfUrl = (u) => (u.startsWith('file://') ? decodeURIComponent(new URL(u).pathname) : u);
const FORMAT_OF = { commonjs: 'commonjs', module: 'module', json: 'json', wasm: 'wasm', builtin: 'builtin', addon: 'addon' };

/** Resolve `request` through the registered hooks: `{ url, format }`. */
function resolveWithHooks(request, parent) {
  const parentURL = parent?.filename ? fileUrlOf(parent.filename) : undefined;
  const resolved = runHookChain(
    'resolve',
    (spec) => {
      if (isBuiltin(spec)) return { url: spec.startsWith('node:') ? spec : 'node:' + spec, format: 'builtin' };
      return { url: fileUrlOf(ownResolveFilename(spec, parent, false)) };
    },
    request,
    { conditions: ['require', 'node', 'node-addons'], importAttributes: {}, parentURL },
  );
  if (typeof resolved.url !== 'string') throw invalidReturn('a URL string', 'resolve', 'url', resolved.url);
  return resolved;
}

/** Load a hook-resolved URL through the load hooks: `{ builtin }` or a loadSource()-shaped result. */
function loadWithHooks(resolved) {
  if (resolved.url.startsWith('node:') && !moduleHooks.some((h) => h.load)) return { builtin: resolved.url.slice(5) };
  const loaded = runHookChain(
    'load',
    (url) => {
      if (url.startsWith('node:')) return { format: 'builtin', source: null };
      const l = loadSource(null, null, pathOfUrl(url));
      return { format: l.ts ? `${l.format}-typescript` : FORMAT_OF[l.format] || l.format, source: l.source, _path: l.path };
    },
    resolved.url,
    { format: resolved.format, conditions: ['require', 'node', 'node-addons'], importAttributes: {} },
  );
  if (loaded.format === 'builtin') return { builtin: resolved.url.replace(/^node:/, '') };
  let source = loaded.source;
  if (source != null && typeof source !== 'string') source = textDecoder.decode(source instanceof ArrayBuffer ? new Uint8Array(source) : source);
  const fmt = String(loaded.format ?? 'commonjs');
  const ts = fmt.endsWith('-typescript') || fmt === 'typescript';
  const format = fmt.replace(/-typescript$/, '') === 'typescript' ? 'commonjs' : fmt.replace(/-typescript$/, '');
  // Sources from hooks have not been through the kernel's CommonJS rewrite.
  return { path: loaded._path || pathOfUrl(resolved.url), format, source, ts, hooked: true };
}

// Handlers take Node's (module, filename) signature; the loader passes the already-read source as
// a third argument, but wrappers installed by loader hooks may call them without it.
const kPrepared = Symbol('owc.preparedSource');
function readSource(filename) {
  const { source, ts } = loadSource(null, null, filename);
  return ts ? prepareTypeScriptCjs(source, filename) : source;
}

/** Type-stripped TypeScript, then the CommonJS rewrite the kernel skipped for it. */
function prepareTypeScriptCjs(source, filename) {
  return rewriteForEval(stripModuleTypes(source, filename));
}
Module._extensions['.js'] = function (module, filename, source) {
  if (source === undefined) source = readSource(filename);
  module[kPrepared] = true;
  module._compile(source, filename);
};
Module._extensions['.cjs'] = Module._extensions['.js'];
const ownJsHandler = Module._extensions['.js'];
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
  const source = value.format === 'builtin' || value.format === 'addon' ? null : textDecoder.decode(bin);
  // TypeScript (Node 26 strips types by default): the kernel returns it unmodified.
  const ts = source !== null && !!typeScriptMode() && isTypeScriptFile(value.path);
  return { path: value.path, format: value.format, source, ts };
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

/**
 * A loader hook (tsx, ts-node, @swc-node/register, ...) has registered a handler for this TypeScript
 * file's extension. The hook then owns the file: it is loaded through `Module._extensions`
 * (CommonJS) even when it uses `import` syntax, the way tsx's hooks take over format detection in
 * Node. OWC does not run ESM loader hooks, so the native ES module path would bypass the hook
 * (and its extensionless `./x` resolution).
 */
export function typeScriptOwnedByHook(filename) {
  if (!isTypeScriptFile(filename)) return false;
  const ext = registeredExtension(filename);
  return ext !== '.js' && Module._extensions[ext] !== ownJsHandler;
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
  // module.registerHooks(): resolve now, load below (only when not cached).
  let hookResolved = null;
  if (!absPath && moduleHooks.length) {
    hookResolved = resolveWithHooks(request, parent);
    if (hookResolved.url.startsWith('node:') && !moduleHooks.some((h) => h.load)) {
      const b = getBuiltin(hookResolved.url.slice(5));
      if (b !== undefined) return b;
    }
    absPath = hookResolved.url.startsWith('node:') ? null : pathOfUrl(hookResolved.url);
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
  if (hookResolved) {
    loaded = loadWithHooks(hookResolved);
    if (loaded.builtin !== undefined) return getBuiltin(loaded.builtin);
  } else {
    try {
      loaded = loadSource(request, parentDir, absPath);
    } catch (e) {
      throw notFound(request, parent, e);
    }
  }
  if (loaded.format === 'builtin') return getBuiltin(loaded.path);
  filename = loaded.path;
  if (cacheKey) Module._pathCache[cacheKey] = filename;
  const cached = Module._cache[filename];
  if (cached) return cached.exports;
  if (loaded.format === 'module' && !(loaded.ts && typeScriptOwnedByHook(filename))) {
    return requireEsm(filename, loaded.ts ? stripModuleTypes(loaded.source, filename) : loaded.source, parent);
  }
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
    let source = loaded.source;
    // Strip types for our own handler; a loader hook (tsx, ts-node, ...) gets the file itself.
    if (loaded.ts) source = handler === ownJsHandler || loaded.hooked ? prepareTypeScriptCjs(source, filename) : undefined;
    else if (loaded.hooked && loaded.format === 'commonjs') source = rewriteForEval(String(source));
    handler(module, filename, source);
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

export function importModule(spec, referrer, options) {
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
  // import attributes (`{ with: { type: 'json' } }`) are passed on to the browser's import()
  const attrs = options?.with ?? options?.assert;
  const url = fsUrl(r.path) + suffix;
  return track(attrs ? importWithAttributes(url, { with: attrs }) : import(/* @vite-ignore */ url));
}

// Built with `new Function`: the bundler (target es2022) would drop the second argument of import().
const importWithAttributes = (() => {
  try {
    return new Function('url', 'options', 'return import(url, options)');
  } catch {
    return (url) => import(/* @vite-ignore */ url);
  }
})();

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
    main: mainEsmPath !== null && path === mainEsmPath,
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
  globalThis.__owc_import = (referrer, spec, options) => importModule(spec, referrer, options);
  globalThis.__owc_meta = makeMeta;
  patchFunctionConstructor();
}

// `new Function('s', 'return import(s)')` (used to keep a real dynamic import in code that
// TypeScript compiles to CommonJS, e.g. @preact/preset-vite) would run the browser's own import():
// give such bodies the kernel's import() rewrite. Like V8, the import resolves relative to the
// module that created the function (found from the stack), else the working directory.
function patchFunctionConstructor() {
  const NativeFunction = globalThis.Function;
  const fsBase = rt.config.origin + rt.config.vmBase + '/fs/';
  const create = (args) => {
    const body = args.length ? String(args[args.length - 1]) : '';
    if (!/\bimport\s*\(/.test(body)) return null;
    const params = args.slice(0, -1).map(String).join(',');
    const src = `(function anonymous(${params}\n) {\n${body}\n})`;
    const rewritten = rewriteForEval(src);
    if (rewritten === src) return null;
    let referrer;
    for (const line of String(new Error().stack).split('\n').slice(1)) {
      const m = /(?:\(|at )(\S+?)(?::\d+){1,2}\)?$/.exec(line.trim());
      // Frames show container paths (stack traces are mapped back to them) or VFS module URLs.
      if (m && (m[1].startsWith(fsBase) || m[1].startsWith('/'))) {
        referrer = m[1];
        break;
      }
    }
    return NativeFunction('__filename', 'return ' + rewritten)(referrer);
  };
  globalThis.Function = new Proxy(NativeFunction, {
    apply: (target, self, args) => create(args) ?? Reflect.apply(target, self, args),
    construct: (target, args, newTarget) => create(args) ?? Reflect.construct(target, args, newTarget),
  });
}

export function runMainCjs(path) {
  return Module._load(path, null, true, path);
}

let mainEsmPath = null;
export function runMainEsm(path) {
  // import.meta.main (Node 24.2+): true for the process' entry module (not in worker threads).
  if (!rt.thread) mainEsmPath = path;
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
