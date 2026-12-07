// node:buffer — the `buffer` npm package (a faithful Uint8Array-based Buffer) plus the
// pieces it lacks: base64url, isUtf8/isAscii, Blob/File, atob/btoa, constants.
import * as npmBuffer from 'buffer/index.js';

const B = npmBuffer.Buffer;
// Only the npm package has this flag (it reads it once, at load); libraries use it to detect a
// browser polyfill and refuse to run (@exodus/bytes, used by Histoire), so Node's Buffer lacks it.
delete B.TYPED_ARRAY_SUPPORT;

const b64ToUrl = (s) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const urlToB64 = (s) => {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  while (s.length % 4) s += '=';
  return s;
};

const origToString = B.prototype.toString;
B.prototype.toString = function (encoding, start, end) {
  if (typeof encoding === 'string' && encoding.toLowerCase() === 'base64url') {
    return b64ToUrl(origToString.call(this, 'base64', start, end));
  }
  return origToString.apply(this, arguments);
};
const origFrom = B.from;
B.from = function (value, encodingOrOffset, length) {
  if (typeof value === 'string' && typeof encodingOrOffset === 'string' && encodingOrOffset.toLowerCase() === 'base64url') {
    return origFrom.call(B, urlToB64(value), 'base64');
  }
  return origFrom.apply(B, arguments);
};
const origIsEncoding = B.isEncoding;
B.isEncoding = (e) => (typeof e === 'string' && e.toLowerCase() === 'base64url') || origIsEncoding(e);
const origByteLength = B.byteLength;
B.byteLength = function (s, enc) {
  if (typeof s === 'string' && typeof enc === 'string' && enc.toLowerCase() === 'base64url') return origByteLength(urlToB64(s), 'base64');
  return origByteLength.apply(B, arguments);
};
// indexOf / lastIndexOf / includes: like Node, accept any Uint8Array as the needle, and an empty
// needle matches at the (clamped) offset instead of returning -1.
for (const name of ['indexOf', 'lastIndexOf']) {
  const orig = B.prototype[name];
  B.prototype[name] = function (val, byteOffset, encoding) {
    if (val instanceof Uint8Array && !B.isBuffer(val)) val = B.from(val.buffer, val.byteOffset, val.byteLength);
    if ((typeof val === 'string' || val instanceof Uint8Array) && (typeof val === 'string' ? B.byteLength(val, typeof byteOffset === 'string' ? byteOffset : encoding) : val.length) === 0) {
      if (typeof byteOffset === 'string' || byteOffset === undefined || byteOffset === null || Number.isNaN(+byteOffset)) byteOffset = name === 'indexOf' ? 0 : this.length;
      let off = Math.trunc(+byteOffset);
      if (off < 0) off = Math.max(0, this.length + off);
      return Math.min(off, this.length);
    }
    return orig.call(this, val, byteOffset, encoding);
  };
}
B.prototype.includes = function (val, byteOffset, encoding) {
  return this.indexOf(val, byteOffset, encoding) !== -1;
};

const origWrite = B.prototype.write;
B.prototype.write = function (string, offset, length, encoding) {
  for (const [i, a] of [offset, length, encoding].entries()) {
    if (typeof a === 'string' && a.toLowerCase() === 'base64url') {
      const args = [urlToB64(string), offset, length, encoding];
      args[i + 1] = 'base64';
      return origWrite.apply(this, args);
    }
  }
  return origWrite.apply(this, arguments);
};
if (!B.copyBytesFrom) {
  B.copyBytesFrom = (view, offset = 0, length) => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const per = view.BYTES_PER_ELEMENT || 1;
    const start = offset * per;
    const end = length === undefined ? bytes.length : start + length * per;
    return B.from(bytes.slice(start, end));
  };
}

export const Buffer = B;
export const SlowBuffer = npmBuffer.SlowBuffer;
export const kMaxLength = npmBuffer.kMaxLength;
export const kStringMaxLength = 2 ** 29 - 24;
export const INSPECT_MAX_BYTES = 50;
export const constants = { MAX_LENGTH: npmBuffer.kMaxLength, MAX_STRING_LENGTH: kStringMaxLength };
export const Blob = globalThis.Blob;
export const File = globalThis.File;
export const atob = globalThis.atob.bind(globalThis);
export const btoa = globalThis.btoa.bind(globalThis);
const utf8 = new TextDecoder('utf-8', { fatal: true });
export function isUtf8(input) {
  try {
    utf8.decode(input);
    return true;
  } catch {
    return false;
  }
}
export function isAscii(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  for (let i = 0; i < b.length; i++) if (b[i] > 127) return false;
  return true;
}
/** Node 23.7+: whether every code unit of `input` (a string) is Latin-1 (<= 0xFF). */
export function isLatin1(input) {
  if (typeof input !== 'string') {
    const e = new TypeError(`The "input" argument must be of type string. Received ${input === null ? 'null' : typeof input === 'object' ? `an instance of ${input.constructor?.name ?? 'Object'}` : `type ${typeof input}`}`);
    e.code = 'ERR_INVALID_ARG_TYPE';
    throw e;
  }
  // eslint-disable-next-line no-control-regex
  return !/[^\u0000-\u00ff]/.test(input);
}
export function transcode(source, from, to) {
  return B.from(B.from(source).toString(from), to);
}
export function resolveObjectURL() {
  return undefined;
}

// SlowBuffer was removed in Node 25 (DEP0030); the named export stays for internal callers.
const buffer = { Buffer, kMaxLength, kStringMaxLength, INSPECT_MAX_BYTES, constants, Blob, File, atob, btoa, isUtf8, isAscii, isLatin1, transcode, resolveObjectURL };
export default buffer;
