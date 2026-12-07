// Smaller builtins: console, tty, vm, perf_hooks, v8, and stubs for
// modules that cannot exist in a browser (cluster, dgram, http2, inspector, wasi, ...).
import EventEmitter from './events.js';
import util from './util.js';
import { Buffer } from './buffer.js';
import childProcess from './child_process.js';
import { rt } from '../runtime/rt.js';
import process from '../runtime/process-core.js';
import { ReadStream as TtyReadStream, WriteStream as TtyWriteStream } from '../runtime/stdio.js';
import { serialize as structuredSerialize, deserialize as structuredDeserialize } from '../runtime/structured.js';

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
// Contexts are not separate realms (a worker cannot create one): code runs against the context
// object through `with`, with `this` bound to it like a context's global object.
const kContext = Symbol('vm.context');
const vmConstants = { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'), DONT_CONTEXTIFY: Symbol('vm_context_no_contextify') };
function runInContextObject(code, ctx, filename) {
  // eslint-disable-next-line no-new-func
  const fn = new Function('__ctx', `with (__ctx) { return eval(${JSON.stringify(code + (filename ? `\n//# sourceURL=${filename}` : ''))}); }`);
  return fn.call(ctx, ctx);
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
  // `vm.createContext(vm.constants.DONT_CONTEXTIFY)` (Node 22.8+) returns a new, ordinary global
  // object instead of contextifying one (jsdom 27 builds its window on it).
  if (obj === vmConstants.DONT_CONTEXTIFY) obj = {};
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
  constants: vmConstants,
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
  Performance: globalThis.Performance,
  PerformanceObserverEntryList: globalThis.PerformanceObserverEntryList,
  PerformanceResourceTiming: globalThis.PerformanceResourceTiming,
  monitorEventLoopDelay: () => new Histogram(),
  createHistogram: () => new Histogram(),
  constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16 },
};
// Event loop utilization is not observable from a Web Worker: reported as fully idle.
function eventLoopUtilization() {
  return { idle: 0, active: 0, utilization: 0 };
}
// timerify (Node 26 also exports it from the module): wraps without recording 'function' entries.
function timerify(fn) {
  if (typeof fn !== 'function') throw Object.assign(new TypeError('The "fn" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' });
  return fn;
}
perf_hooks.eventLoopUtilization = eventLoopUtilization;
perf_hooks.timerify = timerify;
if (globalThis.performance && !globalThis.performance.eventLoopUtilization) {
  globalThis.performance.eventLoopUtilization = eventLoopUtilization;
  globalThis.performance.timerify = timerify;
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
  // Structured clone semantics like V8's serializer (not its wire format).
  serialize: (v) => {
    const u8 = structuredSerialize(v);
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  },
  deserialize: (b) => structuredDeserialize(b),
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
// cluster: fork() starts workers with child_process.fork() (NODE_UNIQUE_ID tells them apart) and
// relays their IPC messages and exits. Servers are not shared through the primary: each worker
// listens on its own, so a port can only be used by one worker at a time.
class ClusterWorker extends EventEmitter {
  constructor({ id, process: proc, state = 'none' }) {
    super();
    this.id = id;
    this.process = proc;
    this.state = state;
    this.exitedAfterDisconnect = undefined;
  }
  send(...args) {
    return this.process.send(...args);
  }
  isConnected() {
    return this.process.connected;
  }
  isDead() {
    return this.process.exitCode != null || this.process.signalCode != null;
  }
}
class PrimaryWorker extends ClusterWorker {
  kill(signal = 'SIGTERM') {
    this.exitedAfterDisconnect = true;
    if (this.process.connected) this.process.disconnect();
    this.process.kill(signal);
  }
  destroy(signal) {
    this.kill(signal);
  }
  disconnect() {
    this.exitedAfterDisconnect = true;
    if (this.process.connected) this.process.disconnect();
    return this;
  }
}
class ChildWorker extends ClusterWorker {
  kill() {
    this.exitedAfterDisconnect = true;
    process.exit(0);
  }
  destroy() {
    this.kill();
  }
  disconnect() {
    this.exitedAfterDisconnect = true;
    process.disconnect?.();
    return this;
  }
}
let nextWorkerId = 0;
export const cluster = Object.assign(new EventEmitter(), {
  isMaster: true,
  isPrimary: true,
  isWorker: false,
  Worker: ClusterWorker,
  workers: {},
  settings: {},
  SCHED_NONE: 1,
  SCHED_RR: 2,
  schedulingPolicy: 2,
  setupPrimary(settings) {
    cluster.settings = {
      args: process.argv.slice(2),
      exec: process.argv[1],
      execArgv: process.execArgv,
      silent: false,
      ...cluster.settings,
      ...settings,
    };
    cluster.emit('setup', cluster.settings);
  },
  fork(env) {
    cluster.setupPrimary();
    const { exec, args, execArgv, silent, cwd, stdio, serialization } = cluster.settings;
    const id = ++nextWorkerId;
    const child = childProcess.fork(exec, args, {
      env: { ...process.env, ...env, NODE_UNIQUE_ID: String(id) },
      execArgv,
      silent,
      cwd,
      stdio,
      serialization,
    });
    const worker = new PrimaryWorker({ id, process: child });
    cluster.workers[id] = worker;
    // Node reports 'online' when the worker has started, after 'fork'
    child.on('spawn', () =>
      process.nextTick(() => {
        worker.state = 'online';
        worker.emit('online');
        cluster.emit('online', worker);
      }),
    );
    child.on('message', (message, handle) => {
      worker.emit('message', message, handle);
      cluster.emit('message', worker, message, handle);
    });
    child.on('error', (err) => worker.emit('error', err));
    child.once('disconnect', () => {
      worker.state = 'disconnected';
      worker.emit('disconnect');
      cluster.emit('disconnect', worker);
    });
    child.once('exit', (code, signal) => {
      worker.state = 'dead';
      delete cluster.workers[id];
      worker.emit('exit', code, signal);
      cluster.emit('exit', worker, code, signal);
    });
    process.nextTick(() => cluster.emit('fork', worker));
    return worker;
  },
  disconnect(cb) {
    const workers = Object.values(cluster.workers);
    for (const w of workers) w.disconnect();
    if (cb) process.nextTick(cb);
  },
});
cluster.setupMaster = cluster.setupPrimary;

/** At startup: a process forked by cluster.fork() becomes a worker (like Node, the id is consumed). */
export function setupClusterWorker() {
  if (process.env.NODE_UNIQUE_ID === undefined) return;
  const id = Number(process.env.NODE_UNIQUE_ID) | 0;
  delete process.env.NODE_UNIQUE_ID;
  const worker = new ChildWorker({ id, process, state: 'online' });
  process.on('message', (message, handle) => worker.emit('message', message, handle));
  process.once('disconnect', () => {
    worker.emit('disconnect');
    if (!worker.exitedAfterDisconnect) process.exit(0);
  });
  Object.assign(cluster, { isMaster: false, isPrimary: false, isWorker: true, worker, workers: undefined });
  for (const k of ['fork', 'setupPrimary', 'setupMaster', 'disconnect']) delete cluster[k];
}
export const dgram = { createSocket: unsupported('dgram', 'createSocket'), Socket: class Socket extends EventEmitter {} };
// http2: no HTTP/2 transport in the browser, but the module surface exists so code that only
// references it (instanceof checks, constants — e.g. Hono's node adapter, Astro) loads.
class Http2ServerRequest extends EventEmitter {}
class Http2ServerResponse extends EventEmitter {}
export const http2 = {
  connect: unsupported('http2', 'connect'),
  createServer: unsupported('http2', 'createServer'),
  createSecureServer: unsupported('http2', 'createSecureServer'),
  performServerHandshake: unsupported('http2', 'performServerHandshake'),
  getDefaultSettings: () => ({ headerTableSize: 4096, enablePush: true, initialWindowSize: 65535, maxFrameSize: 16384, maxConcurrentStreams: 4294967295, maxHeaderListSize: 65535, maxHeaderSize: 65535, enableConnectProtocol: false }),
  getPackedSettings: () => Buffer.alloc(0),
  getUnpackedSettings: () => ({}),
  sensitiveHeaders: Symbol('nodejs.http2.sensitiveHeaders'),
  Http2ServerRequest,
  Http2ServerResponse,
  // Generated from Node.js http2.constants (identical in 22.22.0 and 26.14.0).
  constants: {"NGHTTP2_ERR_FRAME_SIZE_ERROR":-522,"NGHTTP2_SESSION_SERVER":0,"NGHTTP2_SESSION_CLIENT":1,"NGHTTP2_STREAM_STATE_IDLE":1,"NGHTTP2_STREAM_STATE_OPEN":2,"NGHTTP2_STREAM_STATE_RESERVED_LOCAL":3,"NGHTTP2_STREAM_STATE_RESERVED_REMOTE":4,"NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL":5,"NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE":6,"NGHTTP2_STREAM_STATE_CLOSED":7,"NGHTTP2_FLAG_NONE":0,"NGHTTP2_FLAG_END_STREAM":1,"NGHTTP2_FLAG_END_HEADERS":4,"NGHTTP2_FLAG_ACK":1,"NGHTTP2_FLAG_PADDED":8,"NGHTTP2_FLAG_PRIORITY":32,"DEFAULT_SETTINGS_HEADER_TABLE_SIZE":4096,"DEFAULT_SETTINGS_ENABLE_PUSH":1,"DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS":4294967295,"DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE":65535,"DEFAULT_SETTINGS_MAX_FRAME_SIZE":16384,"DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE":65535,"DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL":0,"MAX_MAX_FRAME_SIZE":16777215,"MIN_MAX_FRAME_SIZE":16384,"MAX_INITIAL_WINDOW_SIZE":2147483647,"NGHTTP2_SETTINGS_HEADER_TABLE_SIZE":1,"NGHTTP2_SETTINGS_ENABLE_PUSH":2,"NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS":3,"NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE":4,"NGHTTP2_SETTINGS_MAX_FRAME_SIZE":5,"NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE":6,"NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL":8,"PADDING_STRATEGY_NONE":0,"PADDING_STRATEGY_ALIGNED":1,"PADDING_STRATEGY_MAX":2,"PADDING_STRATEGY_CALLBACK":1,"NGHTTP2_NO_ERROR":0,"NGHTTP2_PROTOCOL_ERROR":1,"NGHTTP2_INTERNAL_ERROR":2,"NGHTTP2_FLOW_CONTROL_ERROR":3,"NGHTTP2_SETTINGS_TIMEOUT":4,"NGHTTP2_STREAM_CLOSED":5,"NGHTTP2_FRAME_SIZE_ERROR":6,"NGHTTP2_REFUSED_STREAM":7,"NGHTTP2_CANCEL":8,"NGHTTP2_COMPRESSION_ERROR":9,"NGHTTP2_CONNECT_ERROR":10,"NGHTTP2_ENHANCE_YOUR_CALM":11,"NGHTTP2_INADEQUATE_SECURITY":12,"NGHTTP2_HTTP_1_1_REQUIRED":13,"NGHTTP2_DEFAULT_WEIGHT":16,"HTTP2_HEADER_STATUS":":status","HTTP2_HEADER_METHOD":":method","HTTP2_HEADER_AUTHORITY":":authority","HTTP2_HEADER_SCHEME":":scheme","HTTP2_HEADER_PATH":":path","HTTP2_HEADER_PROTOCOL":":protocol","HTTP2_HEADER_ACCEPT_ENCODING":"accept-encoding","HTTP2_HEADER_ACCEPT_LANGUAGE":"accept-language","HTTP2_HEADER_ACCEPT_RANGES":"accept-ranges","HTTP2_HEADER_ACCEPT":"accept","HTTP2_HEADER_ACCESS_CONTROL_ALLOW_CREDENTIALS":"access-control-allow-credentials","HTTP2_HEADER_ACCESS_CONTROL_ALLOW_HEADERS":"access-control-allow-headers","HTTP2_HEADER_ACCESS_CONTROL_ALLOW_METHODS":"access-control-allow-methods","HTTP2_HEADER_ACCESS_CONTROL_ALLOW_ORIGIN":"access-control-allow-origin","HTTP2_HEADER_ACCESS_CONTROL_EXPOSE_HEADERS":"access-control-expose-headers","HTTP2_HEADER_ACCESS_CONTROL_REQUEST_HEADERS":"access-control-request-headers","HTTP2_HEADER_ACCESS_CONTROL_REQUEST_METHOD":"access-control-request-method","HTTP2_HEADER_AGE":"age","HTTP2_HEADER_AUTHORIZATION":"authorization","HTTP2_HEADER_CACHE_CONTROL":"cache-control","HTTP2_HEADER_CONNECTION":"connection","HTTP2_HEADER_CONTENT_DISPOSITION":"content-disposition","HTTP2_HEADER_CONTENT_ENCODING":"content-encoding","HTTP2_HEADER_CONTENT_LENGTH":"content-length","HTTP2_HEADER_CONTENT_TYPE":"content-type","HTTP2_HEADER_COOKIE":"cookie","HTTP2_HEADER_DATE":"date","HTTP2_HEADER_ETAG":"etag","HTTP2_HEADER_FORWARDED":"forwarded","HTTP2_HEADER_HOST":"host","HTTP2_HEADER_IF_MODIFIED_SINCE":"if-modified-since","HTTP2_HEADER_IF_NONE_MATCH":"if-none-match","HTTP2_HEADER_IF_RANGE":"if-range","HTTP2_HEADER_LAST_MODIFIED":"last-modified","HTTP2_HEADER_LINK":"link","HTTP2_HEADER_LOCATION":"location","HTTP2_HEADER_RANGE":"range","HTTP2_HEADER_REFERER":"referer","HTTP2_HEADER_SERVER":"server","HTTP2_HEADER_SET_COOKIE":"set-cookie","HTTP2_HEADER_STRICT_TRANSPORT_SECURITY":"strict-transport-security","HTTP2_HEADER_TRANSFER_ENCODING":"transfer-encoding","HTTP2_HEADER_TE":"te","HTTP2_HEADER_UPGRADE_INSECURE_REQUESTS":"upgrade-insecure-requests","HTTP2_HEADER_UPGRADE":"upgrade","HTTP2_HEADER_USER_AGENT":"user-agent","HTTP2_HEADER_VARY":"vary","HTTP2_HEADER_X_CONTENT_TYPE_OPTIONS":"x-content-type-options","HTTP2_HEADER_X_FRAME_OPTIONS":"x-frame-options","HTTP2_HEADER_KEEP_ALIVE":"keep-alive","HTTP2_HEADER_PROXY_CONNECTION":"proxy-connection","HTTP2_HEADER_X_XSS_PROTECTION":"x-xss-protection","HTTP2_HEADER_ALT_SVC":"alt-svc","HTTP2_HEADER_CONTENT_SECURITY_POLICY":"content-security-policy","HTTP2_HEADER_EARLY_DATA":"early-data","HTTP2_HEADER_EXPECT_CT":"expect-ct","HTTP2_HEADER_ORIGIN":"origin","HTTP2_HEADER_PURPOSE":"purpose","HTTP2_HEADER_TIMING_ALLOW_ORIGIN":"timing-allow-origin","HTTP2_HEADER_X_FORWARDED_FOR":"x-forwarded-for","HTTP2_HEADER_PRIORITY":"priority","HTTP2_HEADER_ACCEPT_CHARSET":"accept-charset","HTTP2_HEADER_ACCESS_CONTROL_MAX_AGE":"access-control-max-age","HTTP2_HEADER_ALLOW":"allow","HTTP2_HEADER_CONTENT_LANGUAGE":"content-language","HTTP2_HEADER_CONTENT_LOCATION":"content-location","HTTP2_HEADER_CONTENT_MD5":"content-md5","HTTP2_HEADER_CONTENT_RANGE":"content-range","HTTP2_HEADER_DNT":"dnt","HTTP2_HEADER_EXPECT":"expect","HTTP2_HEADER_EXPIRES":"expires","HTTP2_HEADER_FROM":"from","HTTP2_HEADER_IF_MATCH":"if-match","HTTP2_HEADER_IF_UNMODIFIED_SINCE":"if-unmodified-since","HTTP2_HEADER_MAX_FORWARDS":"max-forwards","HTTP2_HEADER_PREFER":"prefer","HTTP2_HEADER_PROXY_AUTHENTICATE":"proxy-authenticate","HTTP2_HEADER_PROXY_AUTHORIZATION":"proxy-authorization","HTTP2_HEADER_REFRESH":"refresh","HTTP2_HEADER_RETRY_AFTER":"retry-after","HTTP2_HEADER_TRAILER":"trailer","HTTP2_HEADER_TK":"tk","HTTP2_HEADER_VIA":"via","HTTP2_HEADER_WARNING":"warning","HTTP2_HEADER_WWW_AUTHENTICATE":"www-authenticate","HTTP2_HEADER_HTTP2_SETTINGS":"http2-settings","HTTP2_METHOD_ACL":"ACL","HTTP2_METHOD_BASELINE_CONTROL":"BASELINE-CONTROL","HTTP2_METHOD_BIND":"BIND","HTTP2_METHOD_CHECKIN":"CHECKIN","HTTP2_METHOD_CHECKOUT":"CHECKOUT","HTTP2_METHOD_CONNECT":"CONNECT","HTTP2_METHOD_COPY":"COPY","HTTP2_METHOD_DELETE":"DELETE","HTTP2_METHOD_GET":"GET","HTTP2_METHOD_HEAD":"HEAD","HTTP2_METHOD_LABEL":"LABEL","HTTP2_METHOD_LINK":"LINK","HTTP2_METHOD_LOCK":"LOCK","HTTP2_METHOD_MERGE":"MERGE","HTTP2_METHOD_MKACTIVITY":"MKACTIVITY","HTTP2_METHOD_MKCALENDAR":"MKCALENDAR","HTTP2_METHOD_MKCOL":"MKCOL","HTTP2_METHOD_MKREDIRECTREF":"MKREDIRECTREF","HTTP2_METHOD_MKWORKSPACE":"MKWORKSPACE","HTTP2_METHOD_MOVE":"MOVE","HTTP2_METHOD_OPTIONS":"OPTIONS","HTTP2_METHOD_ORDERPATCH":"ORDERPATCH","HTTP2_METHOD_PATCH":"PATCH","HTTP2_METHOD_POST":"POST","HTTP2_METHOD_PRI":"PRI","HTTP2_METHOD_PROPFIND":"PROPFIND","HTTP2_METHOD_PROPPATCH":"PROPPATCH","HTTP2_METHOD_PUT":"PUT","HTTP2_METHOD_REBIND":"REBIND","HTTP2_METHOD_REPORT":"REPORT","HTTP2_METHOD_SEARCH":"SEARCH","HTTP2_METHOD_TRACE":"TRACE","HTTP2_METHOD_UNBIND":"UNBIND","HTTP2_METHOD_UNCHECKOUT":"UNCHECKOUT","HTTP2_METHOD_UNLINK":"UNLINK","HTTP2_METHOD_UNLOCK":"UNLOCK","HTTP2_METHOD_UPDATE":"UPDATE","HTTP2_METHOD_UPDATEREDIRECTREF":"UPDATEREDIRECTREF","HTTP2_METHOD_VERSION_CONTROL":"VERSION-CONTROL","HTTP_STATUS_CONTINUE":100,"HTTP_STATUS_SWITCHING_PROTOCOLS":101,"HTTP_STATUS_PROCESSING":102,"HTTP_STATUS_EARLY_HINTS":103,"HTTP_STATUS_OK":200,"HTTP_STATUS_CREATED":201,"HTTP_STATUS_ACCEPTED":202,"HTTP_STATUS_NON_AUTHORITATIVE_INFORMATION":203,"HTTP_STATUS_NO_CONTENT":204,"HTTP_STATUS_RESET_CONTENT":205,"HTTP_STATUS_PARTIAL_CONTENT":206,"HTTP_STATUS_MULTI_STATUS":207,"HTTP_STATUS_ALREADY_REPORTED":208,"HTTP_STATUS_IM_USED":226,"HTTP_STATUS_MULTIPLE_CHOICES":300,"HTTP_STATUS_MOVED_PERMANENTLY":301,"HTTP_STATUS_FOUND":302,"HTTP_STATUS_SEE_OTHER":303,"HTTP_STATUS_NOT_MODIFIED":304,"HTTP_STATUS_USE_PROXY":305,"HTTP_STATUS_TEMPORARY_REDIRECT":307,"HTTP_STATUS_PERMANENT_REDIRECT":308,"HTTP_STATUS_BAD_REQUEST":400,"HTTP_STATUS_UNAUTHORIZED":401,"HTTP_STATUS_PAYMENT_REQUIRED":402,"HTTP_STATUS_FORBIDDEN":403,"HTTP_STATUS_NOT_FOUND":404,"HTTP_STATUS_METHOD_NOT_ALLOWED":405,"HTTP_STATUS_NOT_ACCEPTABLE":406,"HTTP_STATUS_PROXY_AUTHENTICATION_REQUIRED":407,"HTTP_STATUS_REQUEST_TIMEOUT":408,"HTTP_STATUS_CONFLICT":409,"HTTP_STATUS_GONE":410,"HTTP_STATUS_LENGTH_REQUIRED":411,"HTTP_STATUS_PRECONDITION_FAILED":412,"HTTP_STATUS_PAYLOAD_TOO_LARGE":413,"HTTP_STATUS_URI_TOO_LONG":414,"HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE":415,"HTTP_STATUS_RANGE_NOT_SATISFIABLE":416,"HTTP_STATUS_EXPECTATION_FAILED":417,"HTTP_STATUS_TEAPOT":418,"HTTP_STATUS_MISDIRECTED_REQUEST":421,"HTTP_STATUS_UNPROCESSABLE_ENTITY":422,"HTTP_STATUS_LOCKED":423,"HTTP_STATUS_FAILED_DEPENDENCY":424,"HTTP_STATUS_TOO_EARLY":425,"HTTP_STATUS_UPGRADE_REQUIRED":426,"HTTP_STATUS_PRECONDITION_REQUIRED":428,"HTTP_STATUS_TOO_MANY_REQUESTS":429,"HTTP_STATUS_REQUEST_HEADER_FIELDS_TOO_LARGE":431,"HTTP_STATUS_UNAVAILABLE_FOR_LEGAL_REASONS":451,"HTTP_STATUS_INTERNAL_SERVER_ERROR":500,"HTTP_STATUS_NOT_IMPLEMENTED":501,"HTTP_STATUS_BAD_GATEWAY":502,"HTTP_STATUS_SERVICE_UNAVAILABLE":503,"HTTP_STATUS_GATEWAY_TIMEOUT":504,"HTTP_STATUS_HTTP_VERSION_NOT_SUPPORTED":505,"HTTP_STATUS_VARIANT_ALSO_NEGOTIATES":506,"HTTP_STATUS_INSUFFICIENT_STORAGE":507,"HTTP_STATUS_LOOP_DETECTED":508,"HTTP_STATUS_BANDWIDTH_LIMIT_EXCEEDED":509,"HTTP_STATUS_NOT_EXTENDED":510,"HTTP_STATUS_NETWORK_AUTHENTICATION_REQUIRED":511},
};
export const trace_events = { createTracing: () => ({ enable() {}, disable() {}, enabled: false, categories: '' }), getEnabledCategories: () => undefined };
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
