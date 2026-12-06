// Smaller builtins: console, tty, vm, worker_threads, perf_hooks, v8, and stubs for
// modules that cannot exist in a browser (cluster, dgram, http2, inspector, wasi, ...).
import EventEmitter from './events.js';
import util from './util.js';
import { Buffer } from './buffer.js';
import { rt } from '../runtime/rt.js';
import process from '../runtime/process-core.js';
import { ReadStream as TtyReadStream, WriteStream as TtyWriteStream } from '../runtime/stdio.js';

// ---------------------------------------------------------------- console
const kCounts = Symbol('counts');
const kTimers = Symbol('timers');
const kGroup = Symbol('group');

export class Console {
  constructor(stdout, stderr, ignoreErrors) {
    if (!(this instanceof Console)) return new Console(stdout, stderr, ignoreErrors);
    let opts = stdout;
    if (!stdout || typeof stdout.write === 'function') opts = { stdout, stderr };
    this._stdout = opts.stdout;
    this._stderr = opts.stderr || opts.stdout;
    this._colorMode = opts.colorMode ?? 'auto';
    this._inspectOptions = opts.inspectOptions || {};
    this[kCounts] = new Map();
    this[kTimers] = new Map();
    this[kGroup] = '';
    for (const k of Object.getOwnPropertyNames(Console.prototype)) {
      if (k !== 'constructor' && typeof this[k] === 'function') this[k] = this[k].bind(this);
    }
  }
  _colors(stream) {
    if (this._colorMode !== 'auto') return !!this._colorMode;
    return !!(stream && stream.isTTY && (stream.getColorDepth ? stream.getColorDepth() > 2 : true));
  }
  _write(stream, args) {
    const s = stream || this._stdout;
    const text = util.formatWithOptions({ colors: this._colors(s), ...this._inspectOptions }, ...args);
    const ind = this[kGroup];
    s.write((ind ? ind + text.replace(/\n/g, '\n' + ind) : text) + '\n');
  }
  log(...a) { this._write(this._stdout, a); }
  info(...a) { this._write(this._stdout, a); }
  debug(...a) { this._write(this._stdout, a); }
  error(...a) { this._write(this._stderr, a); }
  warn(...a) { this._write(this._stderr, a); }
  dir(obj, opts) {
    this._stdout.write(this[kGroup] + util.inspect(obj, { colors: this._colors(this._stdout), ...this._inspectOptions, ...opts }) + '\n');
  }
  dirxml(...a) { this.log(...a); }
  trace(...a) {
    const e = new Error(util.format(...a));
    e.name = 'Trace';
    this._stderr.write(this[kGroup] + String(e.stack).split('\n').filter((l, i) => i !== 1).join('\n') + '\n');
  }
  assert(cond, ...a) {
    if (!cond) {
      a[0] = `Assertion failed${a.length ? ': ' + a[0] : ''}`;
      this.warn(...a);
    }
  }
  count(label = 'default') {
    const n = (this[kCounts].get(label) || 0) + 1;
    this[kCounts].set(label, n);
    this.log(`${label}: ${n}`);
  }
  countReset(label = 'default') { this[kCounts].delete(label); }
  group(...a) {
    if (a.length) this.log(...a);
    this[kGroup] += '  ';
  }
  groupCollapsed(...a) { this.group(...a); }
  groupEnd() { this[kGroup] = this[kGroup].slice(0, -2); }
  time(label = 'default') { this[kTimers].set(label, performance.now()); }
  timeEnd(label = 'default') {
    this.timeLog(label);
    this[kTimers].delete(label);
  }
  timeLog(label = 'default', ...data) {
    const t = this[kTimers].get(label);
    if (t === undefined) return this.warn(`Warning: No such label '${label}' for console.timeLog()`);
    const ms = performance.now() - t;
    const fmt = ms >= 1000 ? `${(ms / 1000).toFixed(3)}s` : `${ms.toFixed(3)}ms`;
    this.log(`${label}: ${fmt}`, ...data);
  }
  table(data, props) {
    if (data === null || typeof data !== 'object') return this.log(data);
    const rows = Object.entries(data);
    const cols = new Set();
    for (const [, v] of rows) if (v && typeof v === 'object') for (const k of Object.keys(v)) cols.add(k);
    const headers = ['(index)', ...(props || [...cols])];
    const hasValues = rows.some(([, v]) => v === null || typeof v !== 'object');
    if (hasValues) headers.push('Values');
    const fmt = (v) => (v === undefined ? '' : typeof v === 'string' ? `'${v}'` : util.inspect(v, { depth: 0, colors: false }));
    const table = rows.map(([k, v]) => {
      const r = [k];
      for (const c of headers.slice(1, hasValues ? -1 : undefined)) r.push(v && typeof v === 'object' ? fmt(v[c]) : '');
      if (hasValues) r.push(v === null || typeof v !== 'object' ? fmt(v) : '');
      return r;
    });
    const widths = headers.map((h, i) => Math.max(h.length, ...table.map((r) => String(r[i]).length)) + 2);
    const line = (l, m, r) => l + widths.map((w) => '─'.repeat(w)).join(m) + r;
    const row = (cells) => '│' + cells.map((c, i) => {
      const s = String(c);
      const pad = widths[i] - s.length;
      return ' '.repeat(Math.floor(pad / 2)) + s + ' '.repeat(Math.ceil(pad / 2));
    }).join('│') + '│';
    const out = [line('┌', '┬', '┐'), row(headers), line('├', '┼', '┤'), ...table.map(row), line('└', '┴', '┘')];
    this._stdout.write(out.join('\n') + '\n');
  }
  profile() {}
  profileEnd() {}
  timeStamp() {}
}

// ---------------------------------------------------------------- tty
export const tty = {
  isatty(fd) {
    return !!rt.init?.isTTY?.[fd];
  },
  ReadStream: TtyReadStream,
  WriteStream: TtyWriteStream,
};

// ---------------------------------------------------------------- vm
const kContext = Symbol('vm.context');
function runInContextObject(code, ctx, filename) {
  const keys = Object.keys(ctx).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k));
  // eslint-disable-next-line no-new-func
  const fn = new Function('__ctx', `with (__ctx) { return eval(${JSON.stringify(code + (filename ? `\n//# sourceURL=${filename}` : ''))}); }`);
  void keys;
  return fn(ctx);
}
export class Script {
  constructor(code, opts = {}) {
    this._code = String(code);
    this._filename = typeof opts === 'string' ? opts : opts.filename;
  }
  runInThisContext() {
    return (0, eval)(this._code + (this._filename ? `\n//# sourceURL=${this._filename}` : ''));
  }
  runInContext(ctx) {
    return runInContextObject(this._code, ctx, this._filename);
  }
  runInNewContext(ctx = {}) {
    return runInContextObject(this._code, createContext(ctx), this._filename);
  }
  createCachedData() {
    return Buffer.alloc(0);
  }
}
export function createContext(obj = {}) {
  Object.defineProperty(obj, kContext, { value: true, enumerable: false });
  return obj;
}
export const vm = {
  Script,
  createContext,
  isContext: (o) => !!(o && o[kContext]),
  runInThisContext: (code, opts) => new Script(code, opts).runInThisContext(),
  runInContext: (code, ctx, opts) => new Script(code, opts).runInContext(ctx),
  runInNewContext: (code, ctx, opts) => new Script(code, opts).runInNewContext(ctx),
  compileFunction(code, params = [], opts = {}) {
    // eslint-disable-next-line no-new-func
    return new Function(...params, code + (opts.filename ? `\n//# sourceURL=${opts.filename}` : ''));
  },
  measureMemory: () => Promise.resolve({ total: { jsMemoryEstimate: 0, jsMemoryRange: [0, 0] } }),
  constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'), DONT_CONTEXTIFY: Symbol('vm_context_no_contextify') },
};

// ---------------------------------------------------------------- worker_threads
export const worker_threads = {
  isMainThread: true,
  parentPort: null,
  workerData: null,
  threadId: 0,
  resourceLimits: {},
  SHARE_ENV: Symbol.for('nodejs.worker_threads.SHARE_ENV'),
  MessageChannel: globalThis.MessageChannel,
  MessagePort: globalThis.MessagePort,
  BroadcastChannel: globalThis.BroadcastChannel,
  Worker: class Worker extends EventEmitter {
    constructor() {
      super();
      const e = new Error('worker_threads.Worker is not supported in OpenWebContainer yet');
      e.code = 'ERR_WORKER_UNSUPPORTED_OPERATION';
      throw e;
    }
  },
  markAsUntransferable() {},
  isMarkedAsUntransferable: () => false,
  moveMessagePortToContext: (p) => p,
  receiveMessageOnPort: () => undefined,
  getEnvironmentData: () => undefined,
  setEnvironmentData() {},
};

// ---------------------------------------------------------------- perf_hooks
class Histogram {
  constructor() {
    this.min = 0;
    this.max = 0;
    this.mean = 0;
    this.stddev = 0;
    this.count = 0;
    this.percentiles = new Map();
    this.exceeds = 0;
  }
  percentile() {
    return 0;
  }
  reset() {}
  enable() {
    return true;
  }
  disable() {
    return true;
  }
  record() {}
  recordDelta() {}
}
export const perf_hooks = {
  performance: globalThis.performance,
  PerformanceObserver: globalThis.PerformanceObserver,
  PerformanceEntry: globalThis.PerformanceEntry,
  PerformanceMark: globalThis.PerformanceMark,
  PerformanceMeasure: globalThis.PerformanceMeasure,
  monitorEventLoopDelay: () => new Histogram(),
  createHistogram: () => new Histogram(),
  constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16 },
};
if (globalThis.performance && !globalThis.performance.eventLoopUtilization) {
  globalThis.performance.eventLoopUtilization = () => ({ idle: 0, active: 0, utilization: 0 });
  globalThis.performance.timerify = (fn) => fn;
  globalThis.performance.nodeTiming = { name: 'node', entryType: 'node', startTime: 0, duration: performance.now() };
}

// ---------------------------------------------------------------- v8
export const v8 = {
  getHeapStatistics() {
    const m = performance.memory;
    return {
      total_heap_size: m?.totalJSHeapSize ?? 8e7, total_heap_size_executable: 0, total_physical_size: m?.totalJSHeapSize ?? 8e7,
      total_available_size: 4e9, used_heap_size: m?.usedJSHeapSize ?? 5e7, heap_size_limit: m?.jsHeapSizeLimit ?? 4.3e9,
      malloced_memory: 0, peak_malloced_memory: 0, does_zap_garbage: 0, number_of_native_contexts: 1, number_of_detached_contexts: 0,
      total_global_handles_size: 0, used_global_handles_size: 0, external_memory: 0,
    };
  },
  getHeapSpaceStatistics: () => [],
  getHeapSnapshot() {
    throw new Error('v8.getHeapSnapshot is not supported');
  },
  writeHeapSnapshot() {
    throw new Error('v8.writeHeapSnapshot is not supported');
  },
  setFlagsFromString() {},
  cachedDataVersionTag: () => 0,
  serialize: (v) => Buffer.from(JSON.stringify(v)),
  deserialize: (b) => JSON.parse(Buffer.from(b).toString()),
  isStringOneByteRepresentation: (s) => /^[\x00-\xff]*$/.test(s),
  startupSnapshot: { isBuildingSnapshot: () => false },
};

// ---------------------------------------------------------------- stubs
function unsupported(mod, fn) {
  return () => {
    const e = new Error(`${mod}.${fn}() is not supported in OpenWebContainer`);
    e.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
    throw e;
  };
}
export const inspector = {
  url: () => undefined,
  open() {},
  close() {},
  waitForDebugger() {},
  console: globalThis.console,
  Session: class Session extends EventEmitter {
    connect() {}
    disconnect() {}
    post(_m, _p, cb) {
      if (typeof _p === 'function') cb = _p;
      cb?.(new Error('inspector is not available'));
    }
  },
};
export const cluster = Object.assign(new EventEmitter(), {
  isMaster: true,
  isPrimary: true,
  isWorker: false,
  workers: {},
  settings: {},
  SCHED_NONE: 1,
  SCHED_RR: 2,
  schedulingPolicy: 2,
  fork: unsupported('cluster', 'fork'),
  setupPrimary() {},
  setupMaster() {},
  disconnect(cb) {
    cb?.();
  },
});
export const dgram = { createSocket: unsupported('dgram', 'createSocket'), Socket: class Socket extends EventEmitter {} };
export const http2 = {
  connect: unsupported('http2', 'connect'),
  createServer: unsupported('http2', 'createServer'),
  createSecureServer: unsupported('http2', 'createSecureServer'),
  getDefaultSettings: () => ({}),
  getPackedSettings: () => Buffer.alloc(0),
  getUnpackedSettings: () => ({}),
  sensitiveHeaders: Symbol('nodejs.http2.sensitiveHeaders'),
  constants: {
    NGHTTP2_SESSION_SERVER: 0, NGHTTP2_SESSION_CLIENT: 1, HTTP2_HEADER_STATUS: ':status', HTTP2_HEADER_METHOD: ':method',
    HTTP2_HEADER_AUTHORITY: ':authority', HTTP2_HEADER_SCHEME: ':scheme', HTTP2_HEADER_PATH: ':path',
    HTTP2_HEADER_CONTENT_TYPE: 'content-type', HTTP2_HEADER_CONTENT_LENGTH: 'content-length', HTTP2_METHOD_GET: 'GET',
    HTTP2_METHOD_POST: 'POST', HTTP_STATUS_OK: 200, HTTP_STATUS_NOT_FOUND: 404,
  },
};
export const trace_events = { createTracing: () => ({ enable() {}, disable() {}, enabled: false, categories: '' }), getEnabledCategories: () => undefined };
export const wasi = {
  WASI: class WASI {
    constructor() {
      throw Object.assign(new Error('node:wasi is not supported in OpenWebContainer'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
    }
  },
};
export const domain = {
  create() {
    const d = new EventEmitter();
    d.run = (fn, ...a) => {
      try {
        return fn(...a);
      } catch (e) {
        if (d.listenerCount('error')) d.emit('error', e);
        else throw e;
      }
    };
    d.add = () => {};
    d.remove = () => {};
    d.bind = (fn) => (...a) => d.run(fn, ...a);
    d.intercept = (fn) => (err, ...a) => (err ? d.emit('error', err) : d.run(fn, ...a));
    d.enter = () => {};
    d.exit = () => {};
    d.dispose = () => {};
    d.members = [];
    return d;
  },
  get active() {
    return null;
  },
};
domain.Domain = function Domain() {
  return domain.create();
};
