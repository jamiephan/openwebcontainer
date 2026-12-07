// node:worker_threads — each Worker is a Web Worker started by the kernel worker (not nested inside the
// process' worker, so it can boot even while its parent is blocked in Atomics.wait) running the
// same runtime as processes. Threads share their process' kernel state (pid, fds, cwd) through
// syscall channels of their own. Messages travel over a native MessageChannel, so structured
// cloning, transfer lists, SharedArrayBuffer, WebAssembly.Memory/Module all behave natively.
import EventEmitter from './events.js';
import { Readable, Writable } from './stream.js';
import { Buffer } from './buffer.js';
import process from '../runtime/process-core.js';
import { rt, post, ref, unref } from '../runtime/rt.js';
import { enterRootFrame } from '../runtime/async-context.js';

export const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');
/** Key of the lifecycle messages a thread sends to its Worker object over the shared port. */
export const CTL = '__owc_worker_ctl';

const NativeMessagePort = globalThis.MessagePort;
const NativeMessageChannel = globalThis.MessageChannel;
const NativeBroadcastChannel = globalThis.BroadcastChannel;
const MP = NativeMessagePort?.prototype;
const nativeAdd = MP?.addEventListener;
const nativeRemove = MP?.removeEventListener;
const nativeClose = MP?.close;
const nativeStart = MP?.start;

function codeError(Ctor, code, message) {
  const e = new Ctor(message);
  e.code = code;
  return e;
}

// ---------------------------------------------------------------------------------- MessagePort
// Node's MessagePort is an EventTarget with an EventEmitter-style surface (`on('message', value)`).
// Like Node, a port keeps the event loop alive while it is ref()'d and open: adding the first
// 'message' listener refs it, removing the last one unrefs it, and ref()/unref() set it directly
// (emnapi keeps the process alive during async work by ref()ing a port that has no listeners).

const kMsgListeners = Symbol('owc.port.messageListeners');
const kWrappers = Symbol('owc.port.wrappers');
const kWant = Symbol('owc.port.wantRef');
const kRefd = Symbol('owc.port.refd');
const kClosed = Symbol('owc.port.closed');
const kOnMessage = Symbol('owc.port.onmessage');

const messageListeners = (port) => (port[kMsgListeners]?.size || 0) + (port[kOnMessage] ? 1 : 0);

function updateRef(port) {
  const want = !port[kClosed] && !!port[kWant];
  if (want === !!port[kRefd]) return;
  port[kRefd] = want;
  if (want) ref();
  else unref();
}

function wrappers(port, type) {
  if (!port[kWrappers]) port[kWrappers] = new Map();
  let m = port[kWrappers].get(type);
  if (!m) port[kWrappers].set(type, (m = []));
  return m;
}

/** Make native MessagePorts look like Node's. Idempotent; runs in every process and thread. */
export function installPortCompat() {
  if (!MP || MP.__owcPatched) return;
  Object.defineProperty(MP, '__owcPatched', { value: true });
  const onmessageDesc = Object.getOwnPropertyDescriptor(MP, 'onmessage');
  Object.defineProperties(MP, {
    addEventListener: {
      configurable: true,
      writable: true,
      value(type, fn, opts) {
        nativeAdd.call(this, type, fn, opts);
        if (type === 'message' && fn) {
          const first = messageListeners(this) === 0;
          (this[kMsgListeners] ||= new Set()).add(fn);
          if (first) {
            this[kWant] = true;
            updateRef(this);
          }
        }
      },
    },
    removeEventListener: {
      configurable: true,
      writable: true,
      value(type, fn, opts) {
        nativeRemove.call(this, type, fn, opts);
        if (type === 'message' && this[kMsgListeners]?.delete(fn) && messageListeners(this) === 0) {
          this[kWant] = false;
          updateRef(this);
        }
      },
    },
    onmessage: {
      configurable: true,
      enumerable: true,
      get() {
        return onmessageDesc.get.call(this);
      },
      set(fn) {
        const before = messageListeners(this);
        onmessageDesc.set.call(this, fn);
        this[kOnMessage] = typeof fn === 'function';
        const after = messageListeners(this);
        if (!before !== !after) {
          this[kWant] = after > 0;
          updateRef(this);
        }
      },
    },
    close: {
      configurable: true,
      writable: true,
      value() {
        if (this[kClosed]) return;
        this[kClosed] = true;
        nativeClose.call(this);
        updateRef(this);
        // Node emits 'close' on the port once it is closed.
        setTimeout(() => this.dispatchEvent(new Event('close')), 0);
      },
    },
    on: {
      configurable: true,
      writable: true,
      value(type, fn) {
        const port = this;
        const w = function (e) {
          enterRootFrame();
          if (type === 'message' || type === 'messageerror') fn.call(port, e.data);
          else fn.call(port, e);
        };
        wrappers(this, type).push([fn, w]);
        this.addEventListener(type, w);
        if (type === 'message') nativeStart.call(this);
        return this;
      },
    },
    once: {
      configurable: true,
      writable: true,
      value(type, fn) {
        const port = this;
        const once = function (...a) {
          port.off(type, once);
          return fn.apply(this, a);
        };
        once.listener = fn;
        return this.on(type, once);
      },
    },
    off: {
      configurable: true,
      writable: true,
      value(type, fn) {
        const list = wrappers(this, type);
        const i = list.findIndex(([f]) => f === fn || f.listener === fn);
        if (i >= 0) {
          this.removeEventListener(type, list[i][1]);
          list.splice(i, 1);
        }
        return this;
      },
    },
    removeAllListeners: {
      configurable: true,
      writable: true,
      value(type) {
        for (const t of type === undefined ? [...(this[kWrappers]?.keys() || [])] : [type]) {
          for (const [, w] of wrappers(this, t)) this.removeEventListener(t, w);
          wrappers(this, t).length = 0;
        }
        return this;
      },
    },
    emit: {
      configurable: true,
      writable: true,
      value(type, ...args) {
        const ev = type === 'message' || type === 'messageerror' ? new MessageEvent(type, { data: args[0] }) : new Event(type);
        return this.dispatchEvent(ev);
      },
    },
    listenerCount: {
      configurable: true,
      writable: true,
      value(type) {
        return wrappers(this, type).length;
      },
    },
    ref: {
      configurable: true,
      writable: true,
      value() {
        this[kWant] = true;
        updateRef(this);
      },
    },
    unref: {
      configurable: true,
      writable: true,
      value() {
        this[kWant] = false;
        updateRef(this);
      },
    },
    hasRef: {
      configurable: true,
      writable: true,
      value() {
        return !!this[kRefd];
      },
    },
  });
  MP.addListener = MP.on;
  MP.removeListener = MP.off;
}
installPortCompat();

// ---------------------------------------------------------------------------------- thread state

/** Set by the runtime when this worker is a worker_threads thread (see runtime/worker.js). */
const threadInfo = {
  get isMainThread() {
    return !rt.thread;
  },
  get threadId() {
    return rt.thread ? rt.thread.tid : 0;
  },
  get parentPort() {
    return rt.thread ? rt.thread.port : null;
  },
  get workerData() {
    return rt.thread ? rt.thread.workerData : null;
  },
  get resourceLimits() {
    return rt.thread ? rt.thread.resourceLimits : {};
  },
  get threadName() {
    return rt.thread ? rt.thread.name : '';
  },
};

// worker_threads.locks (Node 24.5+): the Web Locks API, scoped to this process (Node's lock
// manager is per process, shared by its threads; the browser's is per origin).
const webLocks = globalThis.navigator?.locks;
class LockManager {
  #prefix() {
    return `owc:${rt.config?.cid ?? ''}:${process.pid}:`;
  }

  request(name, options, callback) {
    if (typeof options === 'function') [callback, options] = [options, {}];
    if (!webLocks) return Promise.reject(codeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'Web Locks are not available in this browser'));
    const prefix = this.#prefix();
    return webLocks.request(prefix + String(name), options ?? {}, (lock) => callback(lock && { name: lock.name.slice(prefix.length), mode: lock.mode }));
  }

  async query() {
    if (!webLocks) return { held: [], pending: [] };
    const prefix = this.#prefix();
    const s = await webLocks.query();
    const own = (l) => l.name?.startsWith(prefix);
    const strip = (l) => ({ ...l, name: l.name.slice(prefix.length) });
    return { held: (s.held || []).filter(own).map(strip), pending: (s.pending || []).filter(own).map(strip) };
  }
}
const locks = new LockManager();

const environmentData = new Map();

/** Called by the runtime when a thread boots. */
export function initThread(thread) {
  for (const [k, v] of thread.envData || []) environmentData.set(k, v);
}

// ---------------------------------------------------------------------------------- Worker

const kExit = Symbol('owc.worker.exit');
const workers = new Map(); // tid -> Worker (threads started by this thread/process)
let tidView = null;

function allocThreadId() {
  if (!tidView) tidView = new Int32Array(rt.config.tids);
  return Atomics.add(tidView, 0, 1) + 1;
}

const DEFAULT_LIMITS = { maxYoungGenerationSizeMb: 48, maxOldGenerationSizeMb: 2048, codeRangeSizeMb: 0, stackSizeMb: 4 };

function scriptSpec(filename, options) {
  if (options.eval) {
    if (typeof filename !== 'string') throw codeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'filename' must be a string when 'options.eval' is true. Received ${String(filename)}`);
    return { eval: filename };
  }
  if (filename instanceof URL || (filename && typeof filename === 'object' && typeof filename.href === 'string')) {
    const u = new URL(filename.href);
    if (u.protocol === 'file:') return { file: decodeURIComponent(u.pathname) };
    if (u.protocol === 'data:') return { url: u.href };
    throw codeError(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file or data');
  }
  if (typeof filename !== 'string') {
    throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "filename" argument must be of type string or an instance of URL. Received ${filename === null ? 'null' : typeof filename}`);
  }
  if (filename.startsWith('/')) return { file: filename };
  if (filename.startsWith('./') || filename.startsWith('../')) {
    const cwd = process.cwd();
    return { file: normalize((cwd === '/' ? '' : cwd) + '/' + filename) };
  }
  throw codeError(
    TypeError,
    'ERR_WORKER_PATH',
    `The worker script or module filename must be an absolute path or a relative path starting with './' or '../'. Received "${filename}"`,
  );
}

function normalize(p) {
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

class WorkerStdio extends Readable {
  _read() {}
}

export class Worker extends EventEmitter {
  #tid;
  #port;
  #token;
  #exited = false;
  #refd = true;
  #exitWaiters = [];
  #limits;

  constructor(filename, options = {}) {
    super();
    if (options === null || typeof options !== 'object') throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object.');
    const spec = scriptSpec(filename, options);
    if (options.argv !== undefined && !Array.isArray(options.argv)) throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options.argv" property must be an instance of Array.');
    if (options.execArgv !== undefined && !Array.isArray(options.execArgv)) throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options.execArgv" property must be an instance of Array.');
    let env;
    if (options.env === SHARE_ENV || options.env === undefined || options.env === null) env = { ...process.env };
    else if (typeof options.env === 'object') env = Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, String(v)]));
    else throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options.env" property must be of type object or one of undefined, null, or worker_threads.SHARE_ENV.');
    this.#limits = { ...DEFAULT_LIMITS, ...(options.resourceLimits || {}) };
    this.#tid = allocThreadId();
    this.#token = Math.random().toString(36).slice(2);
    const { port1, port2 } = new NativeMessageChannel();
    this.#port = port1;
    const opts = {
      spec,
      env,
      argv: (options.argv || []).map(String),
      execArgv: (options.execArgv || process.execArgv).map(String),
      workerData: options.workerData,
      name: typeof options.name === 'string' ? options.name : '',
      stdin: !!options.stdin,
      stdout: !!options.stdout,
      stderr: !!options.stderr,
      resourceLimits: this.#limits,
      envData: [...environmentData],
      cwd: process.cwd(),
      token: this.#token,
    };
    const transfer = [port2, ...(options.transferList || [])];
    // stdin: true gets its own channel so its chunks never mix with parentPort messages
    const stdinChannel = options.stdin ? new NativeMessageChannel() : null;
    if (stdinChannel) {
      opts.stdinPort = stdinChannel.port2;
      transfer.push(stdinChannel.port2);
    }
    post({ t: 'spawnThread', tid: this.#tid, port: port2, opts, transfer }, transfer);
    workers.set(this.#tid, this);
    nativeAdd.call(port1, 'message', (e) => this.#onMessage(e.data));
    nativeAdd.call(port1, 'messageerror', (e) => {
      enterRootFrame();
      this.emit('messageerror', e.data);
    });
    nativeStart.call(port1);
    ref();
    this.stdin = stdinChannel
      ? new Writable({
          write(chunk, _enc, cb) {
            stdinChannel.port1.postMessage({ chunk: new Uint8Array(chunk) });
            cb();
          },
          final(cb) {
            stdinChannel.port1.postMessage({ end: true });
            stdinChannel.port1.close();
            cb();
          },
        })
      : null;
    this.stdout = new WorkerStdio();
    this.stderr = new WorkerStdio();
    this.performance = { eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }) };
  }

  get threadId() {
    return this.#exited ? -1 : this.#tid;
  }

  get resourceLimits() {
    return this.#exited ? {} : this.#limits;
  }

  #onMessage(d) {
    enterRootFrame();
    if (d && typeof d === 'object' && d[CTL] === this.#token) {
      switch (d.ev) {
        case 'online':
          this.emit('online');
          break;
        case 'error':
          this.emit('error', d.error);
          break;
        case 'stdout':
          this.stdout.push(Buffer.from(d.chunk));
          break;
        case 'stderr':
          this.stderr.push(Buffer.from(d.chunk));
          break;
        case 'exit':
          this[kExit](d.code);
          break;
      }
      return;
    }
    this.emit('message', d);
  }

  /** Thread exited (reported by the thread itself, or by the host on terminate()/crash). */
  [kExit](code) {
    if (this.#exited) return;
    this.#exited = true;
    workers.delete(this.#tid);
    if (this.#refd) unref();
    this.#refd = false;
    try {
      nativeClose.call(this.#port);
    } catch {}
    this.stdout.push(null);
    this.stderr.push(null);
    for (const w of this.#exitWaiters.splice(0)) w(code);
    this.emit('exit', code);
  }

  postMessage(value, transferList) {
    if (this.#exited) return;
    this.#port.postMessage(value, Array.isArray(transferList) ? transferList : transferList?.transfer || []);
  }

  terminate(cb) {
    if (typeof cb === 'function') {
      process.emitWarning('Passing a callback to worker.terminate() is deprecated. It returns a Promise instead.', 'DeprecationWarning', 'DEP0132');
    }
    const p = this.#exited
      ? Promise.resolve(undefined)
      : new Promise((resolve) => {
          this.#exitWaiters.push(resolve);
          post({ t: 'terminateThread', tid: this.#tid });
        });
    if (typeof cb === 'function') p.then((c) => cb(null, c));
    return p;
  }

  ref() {
    if (!this.#refd && !this.#exited) {
      this.#refd = true;
      ref();
    }
  }

  unref() {
    if (this.#refd) {
      this.#refd = false;
      unref();
    }
  }

  getHeapSnapshot() {
    return Promise.reject(codeError(Error, 'ERR_WORKER_NOT_RUNNING', 'Worker instance not running'));
  }

  getHeapStatistics() {
    return Promise.resolve({});
  }

  [Symbol.asyncDispose]() {
    return this.terminate();
  }
}

/** Host notification about a thread started by this worker (terminated or crashed). */
export function onThreadEvent(d) {
  const w = workers.get(d.tid);
  if (!w) return;
  if (d.ev === 'exit') {
    if (d.error) w.emit('error', d.error);
    w[kExit](d.code);
  }
}

// ---------------------------------------------------------------------------------- BroadcastChannel

/** Scoped to the current process: native BroadcastChannels would reach every same-origin worker. */
class BroadcastChannel extends (NativeBroadcastChannel || EventTarget) {
  #name;
  constructor(name) {
    if (arguments.length === 0) throw codeError(TypeError, 'ERR_MISSING_ARGS', 'The "name" argument must be specified');
    super(`owc/${rt.config?.cid}/${process.pid}/${String(name)}`);
    this.#name = String(name);
    ref();
    this._refd = true;
  }
  get name() {
    return this.#name;
  }
  close() {
    if (this._refd) unref();
    this._refd = false;
    super.close();
  }
  ref() {
    if (!this._refd) ref();
    this._refd = true;
    return this;
  }
  unref() {
    if (this._refd) unref();
    this._refd = false;
    return this;
  }
}

// ---------------------------------------------------------------------------------- module

const untransferable = new WeakSet();

const worker_threads = {
  Worker,
  MessageChannel: NativeMessageChannel,
  MessagePort: NativeMessagePort,
  BroadcastChannel,
  SHARE_ENV,
  markAsUntransferable(obj) {
    if (obj && typeof obj === 'object') untransferable.add(obj);
  },
  isMarkedAsUntransferable: (obj) => untransferable.has(obj),
  markAsUncloneable() {},
  moveMessagePortToContext: (port) => port,
  // Synchronous receive needs the message to bypass the event loop, which native MessagePorts
  // cannot do; nothing is ever pending from this function's point of view.
  receiveMessageOnPort(port) {
    if (!(port instanceof NativeMessagePort)) throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
    return undefined;
  },
  getEnvironmentData: (key) => environmentData.get(key),
  setEnvironmentData(key, value) {
    if (value === undefined) environmentData.delete(key);
    else environmentData.set(key, value);
  },
  postMessageToThread() {
    return Promise.reject(codeError(Error, 'ERR_WORKER_MESSAGING_FAILED', 'Cannot find the destination thread or listener'));
  },
  isInternalThread: false,
  locks,
};
for (const k of ['isMainThread', 'threadId', 'threadName', 'parentPort', 'workerData', 'resourceLimits']) {
  Object.defineProperty(worker_threads, k, { enumerable: true, get: () => threadInfo[k] });
}

export default worker_threads;
