// Node.js `async_hooks` module (browser-compatible).
//
// The current context frame lives in runtime/async-context.js, which also propagates it across
// await (via a load-time transform), promise callbacks, timers and microtasks.

import { ctx, runInFrame } from '../runtime/async-context.js';

function invalidArgType(name, type, value) {
  const received =
    value == null ? String(value) : typeof value === 'function' ? `function ${value.name}` : `type ${typeof value} (${String(value)})`;
  const err = new TypeError(`The "${name}" argument must be of type ${type}. Received ${received}`);
  err.code = 'ERR_INVALID_ARG_TYPE';
  return err;
}

// ---------------------------------------------------------------------------
// Execution context state
// ---------------------------------------------------------------------------
const topLevelResource = {};
let currentAsyncId = 1;
let currentTriggerId = 0;
let currentResource = topLevelResource;
let asyncIdCounter = 1;

const enabledHooks = new Set();

function callHooks(name, ...args) {
  if (enabledHooks.size === 0) return;
  for (const hook of [...enabledHooks]) {
    const fn = hook._callbacks[name];
    if (typeof fn === 'function') fn.apply(hook, args);
  }
}


// ---------------------------------------------------------------------------
// AsyncLocalStorage
// ---------------------------------------------------------------------------
export class AsyncLocalStorage {
  #enabled = false;
  #defaultValue;
  #name;

  constructor(options = {}) {
    if (options !== null && typeof options === 'object') {
      this.#defaultValue = options.defaultValue;
      this.#name = options.name !== undefined ? `${options.name}` : '';
    } else {
      this.#name = '';
    }
  }

  get name() {
    return this.#name;
  }

  static bind(fn) {
    if (typeof fn !== 'function') throw invalidArgType('fn', 'function', fn);
    return AsyncResource.bind(fn);
  }

  static snapshot() {
    const captured = ctx.frame;
    return function runInAsyncScope(fn, ...args) {
      return runInFrame(captured, fn, this, args);
    };
  }

  disable() {
    if (this.#enabled) {
      this.#enabled = false;
      if (ctx.frame.has(this)) {
        const frame = new Map(ctx.frame);
        frame.delete(this);
        ctx.frame = frame;
      }
    }
  }

  getStore() {
    if (!this.#enabled) return this.#defaultValue;
    if (ctx.frame.has(this)) return ctx.frame.get(this);
    return this.#defaultValue;
  }

  enterWith(store) {
    this.#enabled = true;
    const frame = new Map(ctx.frame);
    frame.set(this, store);
    ctx.frame = frame;
  }

  /**
   * Node 26: enter `store` until the returned scope is disposed (`using scope = als.withScope(v)`),
   * then restore this storage's previous value; other storages are left as they are.
   */
  withScope(store) {
    const had = ctx.frame.has(this);
    const prev = ctx.frame.get(this);
    this.enterWith(store);
    let done = false;
    const restore = () => {
      if (done) return;
      done = true;
      const frame = new Map(ctx.frame);
      if (had) frame.set(this, prev);
      else frame.delete(this);
      ctx.frame = frame;
    };
    return { [Symbol.dispose]: restore };
  }

  run(store, callback, ...args) {
    this.#enabled = true;
    const frame = new Map(ctx.frame);
    frame.set(this, store);
    return runInFrame(frame, callback, undefined, args);
  }

  exit(callback, ...args) {
    if (!this.#enabled) return Reflect.apply(callback, undefined, args);
    const frame = new Map(ctx.frame);
    frame.delete(this);
    return runInFrame(frame, callback, undefined, args);
  }
}

// ---------------------------------------------------------------------------
// AsyncResource
// ---------------------------------------------------------------------------
const kFrame = Symbol('kFrame');
const kAsyncId = Symbol('kAsyncId');
const kTriggerId = Symbol('kTriggerAsyncId');
const kDestroyed = Symbol('kDestroyed');

export class AsyncResource {
  constructor(type, opts = {}) {
    if (typeof type !== 'string') throw invalidArgType('type', 'string', type);
    let triggerAsyncId = opts;
    let requireManualDestroy = false;
    if (typeof opts !== 'number') {
      triggerAsyncId = opts === undefined || opts === null || opts.triggerAsyncId === undefined
        ? currentAsyncId
        : opts.triggerAsyncId;
      requireManualDestroy = !!(opts && opts.requireManualDestroy);
    }
    if (!Number.isSafeInteger(triggerAsyncId) || triggerAsyncId < -1) {
      const err = new RangeError(`Invalid triggerAsyncId value: ${triggerAsyncId}`);
      err.code = 'ERR_INVALID_ASYNC_ID';
      throw err;
    }
    this[kFrame] = ctx.frame;
    this[kAsyncId] = ++asyncIdCounter;
    this[kTriggerId] = triggerAsyncId;
    this[kDestroyed] = false;
    void requireManualDestroy;
    callHooks('init', this[kAsyncId], type, triggerAsyncId, this);
  }

  runInAsyncScope(fn, thisArg, ...args) {
    const prevFrame = ctx.frame;
    const prevId = currentAsyncId;
    const prevTrigger = currentTriggerId;
    const prevResource = currentResource;
    ctx.frame = this[kFrame];
    currentAsyncId = this[kAsyncId];
    currentTriggerId = this[kTriggerId];
    currentResource = this;
    callHooks('before', currentAsyncId);
    try {
      return Reflect.apply(fn, thisArg, args);
    } finally {
      callHooks('after', this[kAsyncId]);
      ctx.frame = prevFrame;
      currentAsyncId = prevId;
      currentTriggerId = prevTrigger;
      currentResource = prevResource;
    }
  }

  emitDestroy() {
    if (!this[kDestroyed]) {
      this[kDestroyed] = true;
      callHooks('destroy', this[kAsyncId]);
    }
    return this;
  }

  asyncId() {
    return this[kAsyncId];
  }

  triggerAsyncId() {
    return this[kTriggerId];
  }

  bind(fn, thisArg) {
    if (typeof fn !== 'function') throw invalidArgType('fn', 'function', fn);
    let bound;
    if (thisArg === undefined) {
      const resource = this;
      bound = function (...args) {
        args.unshift(fn, this);
        return Reflect.apply(resource.runInAsyncScope, resource, args);
      };
    } else {
      bound = this.runInAsyncScope.bind(this, fn, thisArg);
    }
    let self = this;
    Object.defineProperties(bound, {
      length: { configurable: true, enumerable: false, value: fn.length, writable: false },
      asyncResource: {
        configurable: true,
        enumerable: true,
        get() {
          return self;
        },
        set(val) {
          self = val;
        },
      },
    });
    return bound;
  }

  static bind(fn, type, thisArg) {
    type = type || fn.name || 'bound-anonymous-fn';
    return new AsyncResource(type).bind(fn, thisArg);
  }
}

// ---------------------------------------------------------------------------
// Hooks & ids
// ---------------------------------------------------------------------------
class AsyncHook {
  constructor({ init, before, after, destroy, promiseResolve } = {}) {
    const cbs = { init, before, after, destroy, promiseResolve };
    for (const [k, v] of Object.entries(cbs)) {
      if (v !== undefined && typeof v !== 'function') {
        const err = new TypeError(`hook.${k} must be a function`);
        err.code = 'ERR_ASYNC_CALLBACK';
        throw err;
      }
    }
    this._callbacks = cbs;
  }

  enable() {
    enabledHooks.add(this);
    return this;
  }

  disable() {
    enabledHooks.delete(this);
    return this;
  }
}

export function createHook(callbacks) {
  return new AsyncHook(callbacks);
}

export function executionAsyncId() {
  return currentAsyncId;
}

export function triggerAsyncId() {
  return currentTriggerId;
}

export function executionAsyncResource() {
  return currentResource;
}

export const asyncWrapProviders = Object.freeze(
  Object.assign(Object.create(null), {
    NONE: 0,
    DIRHANDLE: 1,
    DNSCHANNEL: 2,
    ELDHISTOGRAM: 3,
    FILEHANDLE: 4,
    FILEHANDLECLOSEREQ: 5,
    BLOBREADER: 6,
    FSEVENTWRAP: 7,
    FSREQCALLBACK: 8,
    FSREQPROMISE: 9,
    GETADDRINFOREQWRAP: 10,
    GETNAMEINFOREQWRAP: 11,
    HEAPSNAPSHOT: 12,
    HTTP2SESSION: 13,
    HTTP2STREAM: 14,
    HTTP2PING: 15,
    HTTP2SETTINGS: 16,
    HTTPINCOMINGMESSAGE: 17,
    HTTPCLIENTREQUEST: 18,
    JSSTREAM: 19,
    JSUDPWRAP: 20,
    MESSAGEPORT: 21,
    PIPECONNECTWRAP: 22,
    PIPESERVERWRAP: 23,
    PIPEWRAP: 24,
    PROCESSWRAP: 25,
    PROMISE: 26,
    QUERYWRAP: 27,
    SHUTDOWNWRAP: 28,
    SIGNALWRAP: 29,
    STATWATCHER: 30,
    STREAMPIPE: 31,
    TCPCONNECTWRAP: 32,
    TCPSERVERWRAP: 33,
    TCPWRAP: 34,
    TTYWRAP: 35,
    UDPSENDWRAP: 36,
    UDPWRAP: 37,
    SIGINTWATCHDOG: 38,
    WORKER: 39,
    WORKERHEAPSNAPSHOT: 40,
    WRITEWRAP: 41,
    ZLIB: 42,
  }),
);

export default {
  AsyncLocalStorage,
  AsyncResource,
  createHook,
  executionAsyncId,
  triggerAsyncId,
  executionAsyncResource,
  asyncWrapProviders,
};
