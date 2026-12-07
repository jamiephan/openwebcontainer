// The global `process` object. Kept free of stream dependencies so that bundled npm
// polyfills (readable-stream imports `process/`) can alias to it without cycles;
// stdio streams are attached later by stdio.js.
import EventEmitter from '../node/events.js';
import { bindFrame } from './async-context.js';
import { rt, sys, sysRaw, msg, ref, unref } from './rt.js';

const NODE_VERSION = 'v26.14.0';
// Captured at load: programs may replace globalThis.performance (Go's wasm_exec does, with a
// shim built on process.hrtime), so internals must never call the global one.
const perf = globalThis.performance;

class Process extends EventEmitter {}
const process = new Process();

const startTime = perf.now();
let tickQueue = [];
let tickScheduled = false;

function runTicks() {
  tickScheduled = false;
  const q = tickQueue;
  tickQueue = [];
  for (const [fn, args] of q) {
    try {
      fn(...args);
    } catch (e) {
      process._fatal(e);
    }
  }
}

function makeEnv(initial) {
  const target = Object.create(null);
  Object.assign(target, initial);
  return new Proxy(target, {
    set(t, k, v) {
      t[k] = String(v);
      return true;
    },
    defineProperty(t, k, d) {
      t[k] = String(d.value);
      return true;
    },
    deleteProperty(t, k) {
      delete t[k];
      return true;
    },
  });
}

let cwd = '/';
let umask = 0o22;
let sourceMapsEnabled = false;
const captureCallbacks = [];

function invalidArg(name, type, v) {
  const e = new TypeError(`The "${name}" argument must be of type ${type}. Received ${v === null ? 'null' : typeof v}`);
  e.code = 'ERR_INVALID_ARG_TYPE';
  return e;
}

// process.finalization: callbacks run at 'exit' / 'beforeExit' for objects still alive.
const finalizeList = new Set();
const hookedEvents = new Set();
function finalizeOn(ev, obj, cb) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) throw invalidArg('obj', 'object', obj);
  if (typeof cb !== 'function') throw invalidArg('callback', 'function', cb);
  finalizeList.add({ ref: new WeakRef(obj), cb, ev });
  if (!hookedEvents.has(ev)) {
    hookedEvents.add(ev);
    process.on(ev, () => {
      for (const f of [...finalizeList]) {
        if (f.ev !== ev) continue;
        const o = f.ref.deref();
        if (o === undefined) finalizeList.delete(f);
        else f.cb(o, ev);
      }
    });
  }
}
const signalNames = new Set(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2', 'SIGWINCH', 'SIGBREAK']);

Object.assign(process, {
  title: 'node',
  version: NODE_VERSION,
  versions: {
    node: NODE_VERSION.slice(1),
    // Matches Node 26.14.0 (the version emulated), in Node's key order.
    acorn: '8.19.0',
    ada: '4.0.0',
    amaro: '1.3.0',
    ares: '1.34.9',
    brotli: '1.2.1',
    cldr: '48.0',
    icu: '78.3',
    libffi: '3.8.0',
    lief: '1.0.0',
    llhttp: '9.4.4',
    merve: '1.2.2',
    modules: '147',
    napi: '10',
    nbytes: '0.1.4',
    ncrypto: '0.0.1',
    nghttp2: '1.71.0',
    nghttp3: '',
    ngtcp2: '',
    openssl: '3.5.9',
    simdjson: '5.1.1',
    simdutf: '7.7.0',
    sqlite: '3.54.1',
    tz: '2026e',
    undici: '8.12.4',
    unicode: '17.0',
    uv: '1.52.1',
    uvwasi: '0.0.23',
    v8: '14.6.202.34-node.58',
    zlib: '1.3.2.1-motley-9f9f52c',
    zstd: '1.5.7',
    owc: '0.5.0', // x-release-please-version
    // Feature-detection key used by packages (e.g. Next.js SWC) to choose their WebAssembly
    // builds over native binaries in in-browser Node runtimes.
    webcontainer: '0.5.0', // x-release-please-version
  },
  arch: 'x64',
  platform: 'linux',
  release: {
    name: 'node',
    lts: 'Lithium',
    sourceUrl: `https://nodejs.org/download/release/${NODE_VERSION}/node-${NODE_VERSION}.tar.gz`,
    headersUrl: `https://nodejs.org/download/release/${NODE_VERSION}/node-${NODE_VERSION}-headers.tar.gz`,
  },
  argv: ['/usr/local/bin/node'],
  argv0: 'node',
  execArgv: [],
  execPath: '/usr/local/bin/node',
  env: makeEnv({}),
  pid: 1,
  ppid: 0,
  exitCode: undefined,
  config: { target_defaults: {}, variables: { node_shared: false, v8_enable_i18n_support: 1 } },
  // typescript: 'strip' by default (Node 23.6+); worker.js applies --experimental-transform-types /
  // --no-experimental-strip-types and the typescript: false boot option.
  features: { inspector: false, debug: false, uv: true, ipv6: true, tls_alpn: true, tls_sni: true, tls_ocsp: true, tls: true, openssl_is_boringssl: false, cached_builtins: true, require_module: true, dtls: false, quic: false, typescript: 'strip' },
  allowedNodeEnvironmentFlags: new Set(),
  debugPort: 9229,
  connected: false,
  noDeprecation: false,
  throwDeprecation: false,
  traceDeprecation: false,
  browser: false,
  moduleLoadList: [],
  report: { getReport: () => ({ header: { glibcVersionRuntime: '2.36' } }), writeReport() {} },
  nextTick(fn, ...args) {
    if (typeof fn !== 'function') {
      const e = new TypeError('The "callback" argument must be of type function');
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
    tickQueue.push([bindFrame(fn), args]);
    if (!tickScheduled) {
      tickScheduled = true;
      queueMicrotask(runTicks);
    }
  },
  cwd() {
    return cwd;
  },
  chdir(dir) {
    if (rt.thread) {
      const e = new TypeError('process.chdir() is not supported in workers');
      e.code = 'ERR_WORKER_UNSUPPORTED_OPERATION';
      throw e;
    }
    const p = String(dir).startsWith('/') ? String(dir) : cwd.replace(/\/$/, '') + '/' + dir;
    try {
      cwd = sys('chdir', { path: p });
    } catch (e) {
      e.message = `${e.code}: ${e.message.split(': ')[1] || 'no such file or directory'}, chdir ${cwd} -> '${dir}'`;
      throw e;
    }
    process.env.PWD = cwd;
  },
  umask(mask) {
    const old = umask;
    if (mask !== undefined) umask = typeof mask === 'string' ? parseInt(mask, 8) : mask;
    return old;
  },
  getuid: () => 1000,
  geteuid: () => 1000,
  getgid: () => 1000,
  getegid: () => 1000,
  getgroups: () => [1000],
  setuid() {},
  setgid() {},
  hrtime(prev) {
    const t = perf.timeOrigin + perf.now();
    let s = Math.floor(t / 1000);
    let ns = Math.floor((t % 1000) * 1e6);
    if (prev) {
      s -= prev[0];
      ns -= prev[1];
      if (ns < 0) {
        s--;
        ns += 1e9;
      }
    }
    return [s, ns];
  },
  uptime() {
    return (perf.now() - startTime) / 1000;
  },
  memoryUsage() {
    const m = perf.memory;
    const used = m ? m.usedJSHeapSize : 50e6;
    return { rss: used * 1.5, heapTotal: m ? m.totalJSHeapSize : 80e6, heapUsed: used, external: 1e6, arrayBuffers: 1e5 };
  },
  cpuUsage(prev) {
    const us = Math.round(perf.now() * 1000);
    return prev ? { user: us - prev.user, system: 0 } : { user: us, system: 0 };
  },
  resourceUsage() {
    return { userCPUTime: Math.round(perf.now() * 1000), systemCPUTime: 0, maxRSS: 100000, fsRead: 0, fsWrite: 0 };
  },
  constrainedMemory: () => 0,
  availableMemory: () => 4 * 1024 ** 3,
  getActiveResourcesInfo: () => [],
  _getActiveHandles: () => [],
  _getActiveRequests: () => [],
  setSourceMapsEnabled(v) {
    sourceMapsEnabled = !!v;
  },
  setUncaughtExceptionCaptureCallback(fn) {
    if (fn !== null && typeof fn !== 'function') throw invalidArg('fn', 'function or null', fn);
    if (fn && process._captureCb) {
      const e = new Error('`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active');
      e.code = 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET';
      throw e;
    }
    process._captureCb = fn;
  },
  // Node 26: additional capture callbacks (tried after the one set above, last added first).
  addUncaughtExceptionCaptureCallback(fn) {
    if (typeof fn !== 'function') throw invalidArg('fn', 'function', fn);
    captureCallbacks.push(fn);
  },
  hasUncaughtExceptionCaptureCallback() {
    return !!process._captureCb;
  },
  getBuiltinModule(id) {
    if (typeof id !== 'string') throw invalidArg('id', 'string', id);
    const get = globalThis.__owc_builtin;
    const name = id.startsWith('node:') ? id.slice(5) : id;
    if (!get || (!id.startsWith('node:') && ['test', 'test/reporters', 'sqlite', 'sea', 'ffi'].includes(id))) return undefined;
    try {
      return get(name);
    } catch {
      return undefined;
    }
  },
  threadCpuUsage(prev) {
    return process.cpuUsage(prev);
  },
  execve() {
    const e = new Error('process.execve() is not supported in OpenWebContainer (a process image cannot be replaced in a Web Worker)');
    e.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
    throw e;
  },
  ref(maybeRefable) {
    const f = maybeRefable?.[Symbol.for('nodejs.ref')] ?? maybeRefable?.ref;
    if (typeof f === 'function') f.call(maybeRefable);
  },
  unref(maybeRefable) {
    const f = maybeRefable?.[Symbol.for('nodejs.unref')] ?? maybeRefable?.unref;
    if (typeof f === 'function') f.call(maybeRefable);
  },
  finalization: {
    register: (obj, cb) => finalizeOn('exit', obj, cb),
    registerBeforeExit: (obj, cb) => finalizeOn('beforeExit', obj, cb),
    unregister(obj) {
      for (const f of finalizeList) if (f.ref.deref() === obj) finalizeList.delete(f);
    },
  },
  initgroups() {},
  setgroups() {},
  seteuid() {},
  setegid() {},
  _rawDebug(...a) {
    process._writeStderr(a.join(' ') + '\n');
  },
  _tickCallback() {
    runTicks();
  },
  _preload_modules: [],
  _exiting: false,
  domain: null,
  emitWarning(warning, type, code) {
    if (process.noDeprecation && (type === 'DeprecationWarning' || warning?.name === 'DeprecationWarning')) return;
    let w = warning;
    if (typeof warning === 'string') {
      if (typeof type === 'object' && type) {
        code = type.code;
        type = type.type;
      }
      w = new Error(warning);
      w.name = type || 'Warning';
      if (code) w.code = code;
    }
    process.nextTick(() => {
      if (process.listenerCount('warning') > 0) {
        process.emit('warning', w);
      } else if (!process.execArgv.includes('--no-warnings') && process.env.NODE_NO_WARNINGS !== '1') {
        process._writeStderr(`(node:${process.pid}) ${w.code ? `[${w.code}] ` : ''}${w.name}: ${w.message}\n`);
      }
    });
  },
  kill(pid, signal = 'SIGTERM') {
    if (typeof signal === 'number') signal = { 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM', 1: 'SIGHUP', 0: 'SIG0' }[signal] || 'SIGTERM';
    if (signal === 'SIG0') {
      sys('ps').find?.((p) => p.pid === pid);
      return true;
    }
    // Signalling ourselves: tell the kernel about handler changes first (they are otherwise
    // synced in a microtask). `process.once('SIGINT', () => { cleanup(); process.kill(process.pid,
    // 'SIGINT'); })` — as Vite does — relies on the default action (exit) applying by then.
    if (pid === process.pid) syncSignals();
    sys('kill', { pid, signal });
    return true;
  },
  abort() {
    process._writeStderr('Aborted\n');
    process.reallyExit(134);
  },
  binding(name) {
    // Only the legacy `process.binding('constants')` is provided: { os, fs, crypto, zlib, trace,
    // internal }, as in Node. Old `tmp` (in the Prisma CLI) and Emscripten's NODEFS (sharp's
    // WebAssembly build) read it.
    if (name === 'constants') {
      const get = (m) => process.getBuiltinModule(m).constants;
      return { os: get('os'), fs: get('fs'), crypto: get('crypto'), zlib: get('zlib'), trace: {}, internal: {} };
    }
    const e = new Error(`No such module: ${name}`);
    e.code = 'ERR_INVALID_MODULE';
    throw e;
  },
  dlopen() {
    const e = new Error('Native addons (.node files) are not supported in OpenWebContainer');
    e.code = 'ERR_DLOPEN_FAILED';
    throw e;
  },
  exit(code) {
    if (code !== undefined && code !== null) process.exitCode = code;
    if (!rt.exiting) {
      rt.exiting = true;
      try {
        process.emit('exit', process.exitCode ?? 0);
      } catch (e) {
        process._writeStderr(String(e?.stack || e) + '\n');
      }
    }
    process.reallyExit(process.exitCode ?? 0);
  },
  reallyExit(code) {
    rt.exiting = true;
    const c = Number(code) | 0;
    // In a worker_threads thread this ends only the thread.
    if (rt.thread) rt.thread.exit(c);
    // Block forever; the kernel terminates this worker.
    try {
      sysRaw('exit', { code: c });
    } catch {}
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
  _writeStderr(s) {
    msg('write', { fd: 2 }, new TextEncoder().encode(s));
  },
  _fatal(err) {
    if (process._captureCb) return process._captureCb(err);
    for (let i = captureCallbacks.length - 1; i >= 0; i--) if (captureCallbacks[i](err) === true) return;
    if (process.listenerCount('uncaughtException') > 0) {
      try {
        process.emit('uncaughtException', err, 'uncaughtException');
        return;
      } catch (e) {
        err = e;
      }
    }
    // Uncaught errors in a worker thread are not printed: they become the Worker's 'error' event.
    if (rt.thread) {
      process.exitCode = 1;
      if (!rt.exiting) {
        rt.exiting = true;
        try {
          process.emit('exit', 1);
        } catch {}
      }
      return rt.thread.fail(err);
    }
    const text = formatFatal(err);
    process._writeStderr(text);
    process.exitCode = 1;
    if (!rt.exiting) {
      rt.exiting = true;
      try {
        process.emit('exit', 1);
      } catch {}
    }
    process.reallyExit(err && err.code === 'ERR_UNHANDLED_REJECTION' ? 1 : 1);
  },
});
Object.defineProperty(process, 'sourceMapsEnabled', { get: () => sourceMapsEnabled, enumerable: true, configurable: true });

function formatFatal(err) {
  let s;
  if (err instanceof Error || (err && typeof err === 'object' && 'stack' in err)) {
    s = cleanStack(String(err.stack || `${err.name}: ${err.message}`));
    const extra = Object.keys(err).filter((k) => k !== 'stack' && k !== 'message');
    if (extra.length) {
      try {
        const inspect = globalThis.__owc_inspect;
        if (inspect) {
          const props = {};
          for (const k of extra) props[k] = err[k];
          s += ' ' + inspect(props, { colors: false }).replace(/\n/g, '\n');
        }
      } catch {}
    }
  } else {
    const inspect = globalThis.__owc_inspect;
    s = `Uncaught ${inspect ? inspect(err) : String(err)}`;
  }
  return `${s}\n\nNode.js ${NODE_VERSION}\n`;
}

/** Turn worker-specific URLs in stack traces back into file paths. */
export function cleanStack(stack) {
  const base = rt.config?.vmBase;
  let out = stack;
  if (base) {
    const origin = rt.config.origin || '';
    const prefix = (origin + base + '/fs').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(prefix, 'g'), 'file://');
  }
  return out
    .split('\n')
    .filter((l) => !/owc-runtime\.js|\/runtime\/|\bat __owc_/.test(l) || !/^\s+at /.test(l))
    .join('\n');
}

// Keep the kernel informed about which signals have JS handlers, so that it can apply
// default actions (terminate) for the others even if the worker is busy.
function syncSignals() {
  if (rt.thread) return; // signals are delivered to the main thread only
  const list = [...signalNames].filter((s) => process.listenerCount(s) > 0);
  try {
    sys('signals', { list });
  } catch {}
}
process.on('newListener', (ev) => {
  if (signalNames.has(ev)) queueMicrotask(syncSignals);
});
process.on('removeListener', (ev) => {
  if (signalNames.has(ev)) queueMicrotask(syncSignals);
});

process.hrtime.bigint = () => BigInt(Math.round((perf.timeOrigin + perf.now()) * 1e6));

/** Configure from the kernel's init message. */
export function configureProcess(init) {
  process.pid = init.pid;
  process.ppid = init.ppid;
  process.env = makeEnv(init.env || {});
  cwd = init.cwd || '/';
  process.title = 'node';
  globalThis.__owc_process = process;
}

export function setArgv(argv, execArgv) {
  process.argv = argv;
  process.execArgv = execArgv;
}

export { NODE_VERSION, ref, unref };
export default process;
