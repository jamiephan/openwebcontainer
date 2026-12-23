// JavaScript built-ins that Node 26 gets from V8 14.6 but programs here get from the browser's
// engine. Each one is installed only when the engine lacks it, so a current Chromium keeps its
// native implementations. Imported first by worker.js (class bodies elsewhere use Symbol.dispose).
//
// Not polyfilled (too large or impossible to do faithfully): Temporal, Float16Array,
// Intl.DurationFormat, Error.captureStackTrace on non-V8 engines.

const define = (obj, name, value) => {
  if (obj && !(name in obj)) Object.defineProperty(obj, name, { value, writable: true, configurable: true, enumerable: false });
};

// ------------------------------------------------------------------ explicit resource management
if (typeof Symbol.dispose !== 'symbol') Object.defineProperty(Symbol, 'dispose', { value: Symbol('Symbol.dispose') });
if (typeof Symbol.asyncDispose !== 'symbol') Object.defineProperty(Symbol, 'asyncDispose', { value: Symbol('Symbol.asyncDispose') });

if (typeof globalThis.SuppressedError !== 'function') {
  class SuppressedError extends Error {
    constructor(error, suppressed, message) {
      super(message);
      Object.defineProperty(this, 'error', { value: error, writable: true, configurable: true });
      Object.defineProperty(this, 'suppressed', { value: suppressed, writable: true, configurable: true });
    }
  }
  Object.defineProperty(SuppressedError.prototype, 'name', { value: 'SuppressedError', writable: true, configurable: true });
  define(globalThis, 'SuppressedError', SuppressedError);
}

function makeDisposableStack(async) {
  const kind = async ? 'AsyncDisposableStack' : 'DisposableStack';
  const disposeKey = async ? Symbol.asyncDispose : Symbol.dispose;
  class Stack {
    #stack = [];
    #disposed = false;
    get disposed() {
      return this.#disposed;
    }
    #check() {
      if (this.#disposed) throw new ReferenceError(`${kind} already disposed`);
    }
    use(value) {
      this.#check();
      if (value === null || value === undefined) return value;
      let fn = async ? (value[Symbol.asyncDispose] ?? value[Symbol.dispose]) : value[Symbol.dispose];
      if (typeof fn !== 'function') throw new TypeError(`${kind}.use: value is not disposable`);
      this.#stack.push(() => fn.call(value));
      return value;
    }
    adopt(value, onDispose) {
      this.#check();
      if (typeof onDispose !== 'function') throw new TypeError('onDispose must be a function');
      this.#stack.push(() => onDispose(value));
      return value;
    }
    defer(onDispose) {
      this.#check();
      if (typeof onDispose !== 'function') throw new TypeError('onDispose must be a function');
      this.#stack.push(() => onDispose());
    }
    move() {
      this.#check();
      const next = new Stack();
      next.#stack = this.#stack;
      this.#stack = [];
      this.#disposed = true;
      return next;
    }
    [async ? 'disposeAsync' : 'dispose']() {
      if (this.#disposed) return async ? Promise.resolve() : undefined;
      this.#disposed = true;
      const stack = this.#stack;
      this.#stack = [];
      let error;
      let failed = false;
      const fail = (e) => {
        error = failed ? new globalThis.SuppressedError(e, error, 'An error was suppressed during disposal.') : e;
        failed = true;
      };
      if (!async) {
        for (let i = stack.length - 1; i >= 0; i--) {
          try {
            stack[i]();
          } catch (e) {
            fail(e);
          }
        }
        if (failed) throw error;
        return undefined;
      }
      return (async () => {
        for (let i = stack.length - 1; i >= 0; i--) {
          try {
            await stack[i]();
          } catch (e) {
            fail(e);
          }
        }
        if (failed) throw error;
      })();
    }
  }
  Stack.prototype[disposeKey] = Stack.prototype[async ? 'disposeAsync' : 'dispose'];
  Object.defineProperty(Stack.prototype, Symbol.toStringTag, { value: kind, configurable: true });
  Object.defineProperty(Stack, 'name', { value: kind });
  return Stack;
}
define(globalThis, 'DisposableStack', typeof globalThis.DisposableStack === 'function' ? globalThis.DisposableStack : makeDisposableStack(false));
define(globalThis, 'AsyncDisposableStack', typeof globalThis.AsyncDisposableStack === 'function' ? globalThis.AsyncDisposableStack : makeDisposableStack(true));

// ------------------------------------------------------------------ small ES2025/2026 statics
define(Promise, 'try', function (fn, ...args) {
  return new this((resolve) => resolve(fn(...args)));
});
define(Promise, 'withResolvers', function () {
  let resolve, reject;
  const promise = new this((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
});
define(Error, 'isError', (v) => {
  if (v === null || typeof v !== 'object') return false;
  if (v instanceof Error) return true;
  return Object.prototype.toString.call(v) === '[object Error]';
});
define(RegExp, 'escape', (s) => {
  if (typeof s !== 'string') throw new TypeError('RegExp.escape requires a string');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (i === 0 && /[0-9A-Za-z]/.test(c)) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else if ('^$\\.*+?()[]{}|/'.includes(c)) out += '\\' + c;
    else if (',-=<>#&!%:;@~\'`"'.includes(c) || /[\s﻿]/.test(c)) {
      out += code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    } else out += c;
  }
  return out;
});
define(Math, 'f16round', (x) => {
  x = Number(x);
  if (!Number.isFinite(x) || x === 0) return x;
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  if (a >= 65520) return sign * Infinity; // rounds past the largest half (65504)
  if (a < 2 ** -24) return a > 2 ** -25 ? sign * 2 ** -24 : sign * 0;
  const e = Math.max(Math.floor(Math.log2(a)), -14);
  const step = 2 ** (e - 10);
  // round half to even on the half-precision grid
  const q = a / step;
  let r = Math.round(q);
  if (Math.abs(q - Math.trunc(q) - 0.5) < 1e-12 && r % 2 === 1) r -= 1;
  return sign * r * step;
});
if (globalThis.Atomics) define(Atomics, 'pause', () => {});

// ------------------------------------------------------------------ Iterator.concat
const IteratorCtor = globalThis.Iterator;
if (IteratorCtor) {
  define(IteratorCtor, 'concat', function (...iterables) {
    for (const it of iterables) {
      if (it === null || typeof it !== 'object' || typeof it[Symbol.iterator] !== 'function') throw new TypeError('Iterator.concat: argument is not iterable');
    }
    const gen = (function* () {
      for (const it of iterables) yield* it;
    })();
    return IteratorCtor.from ? IteratorCtor.from(gen) : gen;
  });
}

// ------------------------------------------------------------------ Map/WeakMap upsert
for (const C of [Map, WeakMap]) {
  define(C.prototype, 'getOrInsert', function (key, value) {
    if (!this.has(key)) this.set(key, value);
    return this.get(key);
  });
  define(C.prototype, 'getOrInsertComputed', function (key, fn) {
    if (typeof fn !== 'function') throw new TypeError('callbackfn is not a function');
    if (!this.has(key)) this.set(key, fn(key));
    return this.get(key);
  });
}

// ------------------------------------------------------------------ Uint8Array base64 / hex
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function decodeBase64(str, alphabet, lastChunkHandling = 'loose') {
  if (typeof str !== 'string') throw new TypeError('expected a string');
  const table = alphabet === 'base64url' ? B64URL : B64;
  const s = str.replace(/[\t\n\f\r ]/g, '');
  let body = s;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  if (pad) body = s.slice(0, -pad);
  if (pad && (s.length % 4 !== 0)) throw new SyntaxError('invalid base64 padding');
  if (lastChunkHandling === 'strict' && s.length % 4 !== 0) throw new SyntaxError('base64 input must be padded');
  if (body.length % 4 === 1) throw new SyntaxError('invalid base64 length');
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (const c of body) {
    const v = table.indexOf(c);
    if (v < 0) throw new SyntaxError(`invalid base64 character '${c}'`);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}
function decodeHex(str) {
  if (typeof str !== 'string') throw new TypeError('expected a string');
  if (str.length % 2 || /[^0-9a-fA-F]/.test(str)) throw new SyntaxError('invalid hex string');
  const out = new Uint8Array(str.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(str.slice(i * 2, i * 2 + 2), 16);
  return out;
}
define(Uint8Array, 'fromBase64', function (str, options = {}) {
  return new Uint8Array(decodeBase64(str, options?.alphabet, options?.lastChunkHandling));
});
define(Uint8Array, 'fromHex', function (str) {
  return decodeHex(str);
});
define(Uint8Array.prototype, 'toBase64', function (options = {}) {
  const table = options?.alphabet === 'base64url' ? B64URL : B64;
  let out = '';
  for (let i = 0; i < this.length; i += 3) {
    const n = (this[i] << 16) | ((this[i + 1] ?? 0) << 8) | (this[i + 2] ?? 0);
    out += table[(n >> 18) & 63] + table[(n >> 12) & 63];
    out += i + 1 < this.length ? table[(n >> 6) & 63] : options?.omitPadding ? '' : '=';
    out += i + 2 < this.length ? table[n & 63] : options?.omitPadding ? '' : '=';
  }
  return out;
});
define(Uint8Array.prototype, 'toHex', function () {
  let out = '';
  for (let i = 0; i < this.length; i++) out += this[i].toString(16).padStart(2, '0');
  return out;
});
define(Uint8Array.prototype, 'setFromBase64', function (str, options = {}) {
  const bytes = decodeBase64(str, options?.alphabet, options?.lastChunkHandling);
  const n = Math.min(bytes.length, this.length);
  this.set(bytes.subarray(0, n));
  return { read: str.length, written: n };
});
define(Uint8Array.prototype, 'setFromHex', function (str) {
  const bytes = decodeHex(str);
  const n = Math.min(bytes.length, this.length);
  this.set(bytes.subarray(0, n));
  return { read: n * 2, written: n };
});

/** Imported by name from worker.js: the package is "sideEffects": false, so a bare import would be dropped. */
export const polyfillsInstalled = true;
