// Structured serialization: the value semantics of Node's `v8.serialize()` / `serialization:
// 'advanced'` IPC (the HTML structured clone algorithm plus Buffers), as bytes. The byte format is
// our own (JSON with tagged nodes), not V8's wire format: it only has to round-trip between
// processes in the container.
//
// Supported like Node: primitives (undefined, -0, NaN, ±Infinity, BigInt), Boolean/Number/String/
// BigInt objects, Date, RegExp, Map, Set, Error (name, message, stack, cause), ArrayBuffer,
// SharedArrayBuffer (copied), typed arrays, DataView, Buffer, sparse arrays, plain objects, and
// shared or circular references. Functions and symbols throw, like V8.
import { Buffer } from '../node/buffer.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const VIEWS = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
};
if (typeof Float16Array === 'function') VIEWS.Float16Array = Float16Array;

const ERRORS = { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };

function b64(u8) {
  if (u8.toBase64) return u8.toBase64();
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// V8's serializer throws a plain Error (not a DOMException) for values it cannot clone.
const dataCloneError = (what) => new Error(`${what} could not be cloned.`);

/**
 * Encode `value` to a JSON-safe tree. Nodes: JSON scalars stay as they are (except numbers that
 * JSON can't hold), everything else is `[tag, ...]`; objects get an id so later references can
 * point back at them (`['r', id]`).
 */
function encode(value) {
  const ids = new Map();
  const walk = (v) => {
    switch (typeof v) {
      case 'string':
      case 'boolean':
        return v;
      case 'undefined':
        return ['u'];
      case 'number':
        if (Number.isNaN(v)) return ['n', 'NaN'];
        if (v === Infinity) return ['n', 'Infinity'];
        if (v === -Infinity) return ['n', '-Infinity'];
        if (Object.is(v, -0)) return ['n', '-0'];
        return v;
      case 'bigint':
        return ['b', v.toString()];
      case 'function':
        throw dataCloneError(String(v).slice(0, 60));
      case 'symbol':
        throw dataCloneError(String(v));
    }
    if (v === null) return null;
    if (ids.has(v)) return ['r', ids.get(v)];
    const id = ids.size;
    ids.set(v, id);
    if (Array.isArray(v)) {
      // Holes stay holes; extra (non-index) properties are kept like V8 does.
      const items = [];
      const extra = [];
      for (const k of Object.keys(v)) {
        if (String(k >>> 0) === k && k >>> 0 < v.length) items.push([Number(k), walk(v[k])]);
        else extra.push([k, walk(v[k])]);
      }
      return ['a', id, v.length, items, extra];
    }
    if (v instanceof Date) return ['D', id, v.getTime()];
    if (v instanceof RegExp) return ['R', id, v.source, v.flags];
    if (v instanceof Map) return ['M', id, [...v].map(([k, x]) => [walk(k), walk(x)])];
    if (v instanceof Set) return ['S', id, [...v].map(walk)];
    if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && v instanceof SharedArrayBuffer)) return ['B', id, b64(new Uint8Array(v))];
    if (ArrayBuffer.isView(v)) {
      const type = Buffer.isBuffer(v) ? 'Buffer' : v instanceof DataView ? 'DataView' : v.constructor?.name;
      if (type !== 'Buffer' && !VIEWS[type]) throw dataCloneError(String(type));
      return ['V', id, type, b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))];
    }
    if (v instanceof Error) {
      const name = ERRORS[v.name] ? v.name : 'Error';
      const out = ['E', id, name, String(v.message), v.stack === undefined ? null : String(v.stack)];
      if ('cause' in v) out.push(walk(v.cause));
      return out;
    }
    if (v instanceof Boolean || v instanceof Number || v instanceof String || v instanceof BigInt) {
      return ['W', id, walk(v.valueOf())];
    }
    const tag = Object.prototype.toString.call(v);
    if (tag === '[object Promise]' || tag === '[object WeakMap]' || tag === '[object WeakSet]' || tag === '[object WeakRef]') throw dataCloneError(tag);
    // Any other object (class instances included) becomes a plain object of its own enumerable
    // string-keyed properties.
    return ['o', id, Object.keys(v).map((k) => [k, walk(v[k])])];
  };
  return walk(value);
}

function decode(tree) {
  const refs = [];
  const walk = (n) => {
    if (!Array.isArray(n)) return n;
    switch (n[0]) {
      case 'u':
        return undefined;
      case 'n':
        return n[1] === '-0' ? -0 : Number(n[1]);
      case 'b':
        return BigInt(n[1]);
      case 'r':
        return refs[n[1]];
      case 'a': {
        const a = new Array(n[2]);
        refs[n[1]] = a;
        for (const [i, x] of n[3]) a[i] = walk(x);
        for (const [k, x] of n[4]) a[k] = walk(x);
        return a;
      }
      case 'D':
        return (refs[n[1]] = new Date(n[2]));
      case 'R':
        return (refs[n[1]] = new RegExp(n[2], n[3]));
      case 'M': {
        const m = (refs[n[1]] = new Map());
        for (const [k, x] of n[2]) m.set(walk(k), walk(x));
        return m;
      }
      case 'S': {
        const s = (refs[n[1]] = new Set());
        for (const x of n[2]) s.add(walk(x));
        return s;
      }
      case 'B':
        return (refs[n[1]] = unb64(n[2]).buffer);
      case 'V': {
        const bytes = unb64(n[3]);
        if (n[2] === 'Buffer') return (refs[n[1]] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        const C = VIEWS[n[2]];
        const per = C.BYTES_PER_ELEMENT || 1;
        return (refs[n[1]] = C === DataView ? new DataView(bytes.buffer) : new C(bytes.buffer, 0, bytes.byteLength / per));
      }
      case 'E': {
        const e = new (ERRORS[n[2]] || Error)(n[3]);
        refs[n[1]] = e;
        if (n[4] === null) delete e.stack;
        else Object.defineProperty(e, 'stack', { value: n[4], writable: true, configurable: true, enumerable: false });
        if (n.length > 5) Object.defineProperty(e, 'cause', { value: walk(n[5]), writable: true, configurable: true, enumerable: false });
        return e;
      }
      case 'W': {
        const v = walk(n[2]);
        return (refs[n[1]] = Object(v));
      }
      case 'o': {
        const o = (refs[n[1]] = {});
        for (const [k, x] of n[2]) o[k] = walk(x);
        return o;
      }
    }
    throw new Error(`structured deserialize: unknown tag ${n[0]}`);
  };
  return walk(tree);
}

/** @returns {Uint8Array} */
export function serialize(value) {
  return enc.encode(JSON.stringify(encode(value)));
}

export function deserialize(bytes) {
  return decode(JSON.parse(dec.decode(bytes)));
}
