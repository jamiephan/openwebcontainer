// node:crypto — hashing/HMAC/PBKDF2 are synchronous (as in Node) and implemented in Rust
// (WASM); randomness comes from crypto.getRandomValues; webcrypto is the browser's.
import { Buffer } from './buffer.js';
import { Transform } from './stream.js';
import { rt } from '../runtime/rt.js';
import process from '../runtime/process-core.js';

const web = globalThis.crypto;

function bytes(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding || 'utf8');
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data && data.type === 'secret' && data._key) return data._key;
  throw Object.assign(new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.'), { code: 'ERR_INVALID_ARG_TYPE' });
}

function out(buf, encoding) {
  const b = Buffer.from(buf);
  return encoding && encoding !== 'buffer' ? b.toString(encoding) : b;
}

const HASHES = ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'RSA-MD5', 'RSA-SHA1', 'RSA-SHA256', 'RSA-SHA512'];
function normAlg(a) {
  return String(a).toLowerCase().replace(/^rsa-/, '').replace('sha-', 'sha');
}

export class Hash extends Transform {
  constructor(algorithm, _opts, _inner) {
    super();
    this._alg = normAlg(algorithm);
    try {
      this._h = _inner || new rt.wasm.Hasher(this._alg);
    } catch {
      throw Object.assign(new Error('Digest method not supported'), { code: 'ERR_CRYPTO_INVALID_DIGEST' });
    }
    this._done = false;
  }
  update(data, encoding) {
    if (this._done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' });
    this._h.update(bytes(data, encoding));
    return this;
  }
  digest(encoding) {
    if (this._done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' });
    this._done = true;
    return out(this._h.digest(), encoding);
  }
  copy() {
    return new Hash(this._alg, undefined, this._h.copy());
  }
  _transform(chunk, enc, cb) {
    this.update(chunk, enc);
    cb();
  }
  _flush(cb) {
    this.push(this.digest());
    cb();
  }
}

export class Hmac extends Transform {
  constructor(algorithm, key) {
    super();
    try {
      this._h = new rt.wasm.Hmac(normAlg(algorithm), bytes(key));
    } catch {
      throw Object.assign(new Error(`Invalid digest: ${algorithm}`), { code: 'ERR_CRYPTO_INVALID_DIGEST' });
    }
    this._done = false;
  }
  update(data, encoding) {
    this._h.update(bytes(data, encoding));
    return this;
  }
  digest(encoding) {
    if (this._done) return out(new Uint8Array(0), encoding);
    this._done = true;
    return out(this._h.digest(), encoding);
  }
  _transform(chunk, enc, cb) {
    this.update(chunk, enc);
    cb();
  }
  _flush(cb) {
    this.push(this.digest());
    cb();
  }
}

export function createHash(alg, opts) {
  return new Hash(alg, opts);
}
export function createHmac(alg, key) {
  return new Hmac(alg, key);
}
export function hash(alg, data, outputEncoding = 'hex') {
  return createHash(alg).update(data).digest(outputEncoding);
}
export function getHashes() {
  return HASHES.slice();
}
export function getCiphers() {
  return [];
}
export function getCurves() {
  return ['prime256v1', 'secp384r1', 'secp521r1'];
}

export function randomFillSync(buf, offset = 0, size) {
  const u8 = new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength);
  const end = size === undefined ? u8.length : offset + size;
  for (let i = offset; i < end; i += 65536) web.getRandomValues(u8.subarray(i, Math.min(end, i + 65536)));
  return buf;
}
export function randomFill(buf, offset, size, cb) {
  if (typeof offset === 'function') {
    cb = offset;
    offset = 0;
    size = undefined;
  } else if (typeof size === 'function') {
    cb = size;
    size = undefined;
  }
  randomFillSync(buf, offset, size);
  process.nextTick(cb, null, buf);
}
export function randomBytes(n, cb) {
  const b = Buffer.alloc(n);
  randomFillSync(b);
  if (cb) {
    process.nextTick(cb, null, b);
    return;
  }
  return b;
}
export const pseudoRandomBytes = randomBytes;
export const prng = randomBytes;
export const rng = randomBytes;
export function randomUUID() {
  return web.randomUUID();
}
export function randomInt(min, max, cb) {
  if (max === undefined || typeof max === 'function') {
    cb = max;
    max = min;
    min = 0;
  }
  const range = max - min;
  const buf = new Uint32Array(1);
  let v;
  const limit = Math.floor(0x100000000 / range) * range;
  do {
    web.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  const r = min + (v % range);
  if (cb) {
    process.nextTick(cb, null, r);
    return;
  }
  return r;
}
export function getRandomValues(arr) {
  return web.getRandomValues(arr);
}

export function timingSafeEqual(a, b) {
  const x = bytes(a);
  const y = bytes(b);
  if (x.length !== y.length) throw Object.assign(new RangeError('Input buffers must have the same byte length'), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' });
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export function pbkdf2Sync(password, salt, iterations, keylen, digest = 'sha1') {
  return Buffer.from(rt.wasm.pbkdf2(normAlg(digest), bytes(password), bytes(salt), iterations, keylen));
}
export function pbkdf2(password, salt, iterations, keylen, digest, cb) {
  if (typeof digest === 'function') {
    cb = digest;
    digest = 'sha1';
  }
  let r;
  try {
    r = pbkdf2Sync(password, salt, iterations, keylen, digest);
  } catch (e) {
    return process.nextTick(cb, e);
  }
  process.nextTick(cb, null, r);
}

export function hkdfSync(digest, ikm, salt, info, keylen) {
  const prk = createHmac(digest, bytes(salt)).update(bytes(ikm)).digest();
  const n = Math.ceil(keylen / prk.length);
  let t = Buffer.alloc(0);
  const okm = [];
  for (let i = 1; i <= n; i++) {
    t = createHmac(digest, prk).update(Buffer.concat([t, bytes(info), Buffer.from([i])])).digest();
    okm.push(t);
  }
  return Buffer.concat(okm).subarray(0, keylen).buffer.slice(0, keylen);
}
export function hkdf(digest, ikm, salt, info, keylen, cb) {
  process.nextTick(cb, null, hkdfSync(digest, ikm, salt, info, keylen));
}

function unsupported(name) {
  return () => {
    throw Object.assign(new Error(`crypto.${name} is not supported in OpenWebContainer yet`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
  };
}

export class KeyObject {
  constructor(type, key) {
    this.type = type;
    this._key = key;
    this.symmetricKeySize = type === 'secret' ? key.length : undefined;
  }
  export() {
    return Buffer.from(this._key);
  }
  equals(o) {
    return o instanceof KeyObject && timingSafeEqual(this._key, o._key);
  }
}
export function createSecretKey(key, encoding) {
  return new KeyObject('secret', Buffer.from(bytes(key, encoding)));
}

export const createCipheriv = unsupported('createCipheriv');
export const createDecipheriv = unsupported('createDecipheriv');
export const createSign = unsupported('createSign');
export const createVerify = unsupported('createVerify');
export const sign = unsupported('sign');
export const verify = unsupported('verify');
export const generateKeyPair = unsupported('generateKeyPair');
export const generateKeyPairSync = unsupported('generateKeyPairSync');
export const createPrivateKey = unsupported('createPrivateKey');
export const createPublicKey = unsupported('createPublicKey');
export const publicEncrypt = unsupported('publicEncrypt');
export const privateDecrypt = unsupported('privateDecrypt');
export const createECDH = unsupported('createECDH');
export const createDiffieHellman = unsupported('createDiffieHellman');
export const scryptSync = unsupported('scryptSync');
export const scrypt = unsupported('scrypt');

export const webcrypto = web;
export const subtle = web.subtle;
export const constants = { RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_PKCS1_PSS_PADDING: 6, POINT_CONVERSION_UNCOMPRESSED: 4 };
export function getFips() {
  return 0;
}
export function setFips() {}
export function secureHeapUsed() {
  return { total: 0, min: 0, used: 0, utilization: 0 };
}

const crypto = {
  Hash, Hmac, KeyObject, createHash, createHmac, hash, getHashes, getCiphers, getCurves, randomBytes, pseudoRandomBytes, prng, rng,
  randomFill, randomFillSync, randomUUID, randomInt, getRandomValues, timingSafeEqual, pbkdf2, pbkdf2Sync, hkdf, hkdfSync,
  createSecretKey, createCipheriv, createDecipheriv, createSign, createVerify, sign, verify, generateKeyPair, generateKeyPairSync,
  createPrivateKey, createPublicKey, publicEncrypt, privateDecrypt, createECDH, createDiffieHellman, scrypt, scryptSync,
  webcrypto, subtle, constants, getFips, setFips, secureHeapUsed,
};
export default crypto;
