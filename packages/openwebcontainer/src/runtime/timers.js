// Node-style timers (Timeout / Immediate objects with ref/unref) that participate in
// event-loop liveness tracking.
import { ref, unref, macrotask } from './rt.js';
import { bindFrame } from './async-context.js';

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);

let nextId = 1;
const byId = new Map();

export class Timeout {
  constructor(cb, ms, args, repeat) {
    this._cb = cb;
    this._ms = Math.max(1, Number(ms) || 1);
    if (!(this._ms <= 2147483647)) this._ms = 1;
    this._args = args;
    this._repeat = repeat;
    this._ref = true;
    this._active = true;
    this._id = nextId++;
    this._idleTimeout = this._ms;
    byId.set(this._id, this);
    ref();
    this._start();
  }
  _start() {
    const run = () => {
      if (!this._active) return;
      if (!this._repeat) this._clear(false);
      try {
        this._cb.apply(this, this._args);
      } finally {
        if (!this._repeat && !this._active) {
          /* already unref'd in _clear */
        }
      }
    };
    this._handle = this._repeat ? nativeSetInterval(run, this._ms) : nativeSetTimeout(run, this._ms);
  }
  _clear(stopNative = true) {
    if (!this._active) return;
    this._active = false;
    if (stopNative) (this._repeat ? nativeClearInterval : nativeClearTimeout)(this._handle);
    byId.delete(this._id);
    if (this._ref) unref();
  }
  ref() {
    if (!this._ref && this._active) {
      this._ref = true;
      ref();
    }
    return this;
  }
  unref() {
    if (this._ref && this._active) {
      this._ref = false;
      unref();
    }
    return this;
  }
  hasRef() {
    return this._ref;
  }
  refresh() {
    if (this._active) {
      (this._repeat ? nativeClearInterval : nativeClearTimeout)(this._handle);
      this._start();
    }
    return this;
  }
  close() {
    this._clear();
    return this;
  }
  [Symbol.toPrimitive]() {
    return this._id;
  }
  [Symbol.dispose]() {
    this._clear();
  }
}

export class Immediate {
  constructor(cb, args) {
    this._cb = cb;
    this._args = args;
    this._ref = true;
    this._active = true;
    ref();
    macrotask(() => {
      if (!this._active) return;
      this._active = false;
      try {
        this._cb.apply(this, this._args);
      } finally {
        if (this._ref) unref();
      }
    });
  }
  _clear() {
    if (!this._active) return;
    this._active = false;
    if (this._ref) unref();
  }
  ref() {
    if (!this._ref && this._active) {
      this._ref = true;
      ref();
    }
    return this;
  }
  unref() {
    if (this._ref && this._active) {
      this._ref = false;
      unref();
    }
    return this;
  }
  hasRef() {
    return this._ref;
  }
  [Symbol.dispose]() {
    this._clear();
  }
}

function checkCb(cb) {
  if (typeof cb !== 'function') {
    const e = new TypeError(`The "callback" argument must be of type function. Received ${cb === null ? 'null' : typeof cb}`);
    e.code = 'ERR_INVALID_ARG_TYPE';
    throw e;
  }
}

// Callbacks run in the AsyncLocalStorage context that was current when they were scheduled.
export function setTimeout(cb, ms, ...args) {
  checkCb(cb);
  return new Timeout(bindFrame(cb), ms, args, false);
}
export function setInterval(cb, ms, ...args) {
  checkCb(cb);
  return new Timeout(bindFrame(cb), ms, args, true);
}
export function setImmediate(cb, ...args) {
  checkCb(cb);
  return new Immediate(bindFrame(cb), args);
}
export function clearTimeout(t) {
  if (t == null) return;
  if (t instanceof Timeout) return t._clear();
  const found = byId.get(typeof t === 'object' ? +t : t);
  if (found) found._clear();
}
export const clearInterval = clearTimeout;
export function clearImmediate(i) {
  if (i instanceof Immediate) i._clear();
}

function abortError(signal) {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  e.cause = signal?.reason;
  return e;
}

export const promises = {
  setTimeout(ms, value, opts = {}) {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) return reject(abortError(opts.signal));
      const t = setTimeout(() => resolve(value), ms);
      if (opts.ref === false) t.unref();
      opts.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(abortError(opts.signal));
      }, { once: true });
    });
  },
  setImmediate(value, opts = {}) {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) return reject(abortError(opts.signal));
      const i = setImmediate(() => resolve(value));
      if (opts.ref === false) i.unref();
    });
  },
  async *setInterval(ms, value, opts = {}) {
    while (true) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      await promises.setTimeout(ms, undefined, opts);
      yield value;
    }
  },
  scheduler: {
    wait: (ms, opts) => promises.setTimeout(ms, undefined, opts),
    yield: () => promises.setImmediate(),
  },
};

export const scheduler = promises.scheduler;

const timers = {
  setTimeout,
  setInterval,
  setImmediate,
  clearTimeout,
  clearInterval,
  clearImmediate,
  promises,
  Timeout,
  Immediate,
  // timers.active/enroll/unenroll/_unrefActive were removed in Node 25 (DEP0095, DEP0096, DEP0126, DEP0127).
};
export default timers;
