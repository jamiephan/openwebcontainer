// node:crypto — hashing/HMAC/PBKDF2 are synchronous (as in Node) and implemented in Rust
// (WASM); randomness comes from crypto.getRandomValues; webcrypto is the browser's.
import { Buffer } from './buffer.js';
import { Transform } from './stream.js';
import { rt } from '../runtime/rt.js';
import process from '../runtime/process-core.js';
import { StringDecoder } from 'string_decoder';
import { expandKey, encryptBlock, decryptBlock, Ghash } from './_aes.js';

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
      // As in Node 17+ (OpenSSL 3): legacy digests are "unsupported" with an OpenSSL code, which
      // libraries check to fall back to their own implementation (loader-utils/webpack 4: md4);
      // unknown names are plain errors without a code.
      if (/^(md4|whirlpool)$/i.test(String(algorithm))) {
        throw Object.assign(new Error('error:0308010C:digital envelope routines::unsupported'), { code: 'ERR_OSSL_EVP_UNSUPPORTED', library: 'digital envelope routines', reason: 'unsupported' });
      }
      throw new Error('Digest method not supported');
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
  return [...CIPHERS.keys()].sort();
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
// crypto.pseudoRandomBytes/prng/rng were removed in Node 24 (DEP0115).
export function randomUUID() {
  return web.randomUUID();
}

/** RFC 9562 version 7 UUID: 48-bit Unix ms timestamp, then random bits (Node 25.2+). */
export function randomUUIDv7() {
  const b = new Uint8Array(16);
  web.getRandomValues(b);
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------------------------------------------------------- primes (BigInt Miller-Rabin)
function toBigInt(candidate) {
  if (typeof candidate === 'bigint') return candidate;
  if (candidate instanceof ArrayBuffer || ArrayBuffer.isView(candidate)) {
    const u = candidate instanceof ArrayBuffer ? new Uint8Array(candidate) : new Uint8Array(candidate.buffer, candidate.byteOffset, candidate.byteLength);
    let v = 0n;
    for (const x of u) v = (v << 8n) | BigInt(x);
    return v;
  }
  throw Object.assign(new TypeError('The "candidate" argument must be an instance of ArrayBuffer, Buffer, TypedArray, DataView, or bigint.'), { code: 'ERR_INVALID_ARG_TYPE' });
}
function modPow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    e >>= 1n;
    b = (b * b) % m;
  }
  return r;
}
function randomBelow(n) {
  const len = Math.ceil(n.toString(16).length / 2) + 8;
  return toBigInt(randomBytes(len)) % n;
}
const SMALL_PRIMES = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n];
function isProbablePrime(n, checks = 0) {
  if (n < 2n) return false;
  for (const p of SMALL_PRIMES) {
    if (n === p) return true;
    if (n % p === 0n) return false;
  }
  let d = n - 1n;
  let s = 0;
  while ((d & 1n) === 0n) {
    d >>= 1n;
    s++;
  }
  const rounds = checks > 0 ? checks : 40;
  outer: for (let i = 0; i < rounds; i++) {
    const a = 2n + randomBelow(n - 3n);
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    for (let r = 1; r < s; r++) {
      x = (x * x) % n;
      if (x === n - 1n) continue outer;
    }
    return false;
  }
  return true;
}
export function checkPrimeSync(candidate, options = {}) {
  return isProbablePrime(toBigInt(candidate), options?.checks ?? 0);
}
export function checkPrime(candidate, options, cb) {
  if (typeof options === 'function') [cb, options] = [options, {}];
  let r;
  try {
    r = checkPrimeSync(candidate, options);
  } catch (e) {
    return process.nextTick(cb, e);
  }
  process.nextTick(cb, null, r);
}
export function generatePrimeSync(size, options = {}) {
  if (!Number.isInteger(size) || size < 1) throw Object.assign(new RangeError(`The value of "size" is out of range. It must be >= 1 && <= 2147483647. Received ${size}`), { code: 'ERR_OUT_OF_RANGE' });
  const { safe = false, bigint = false } = options ?? {};
  const add = options?.add !== undefined ? toBigInt(options.add) : null;
  const rem = options?.rem !== undefined ? toBigInt(options.rem) : null;
  const top = 1n << BigInt(size - 1);
  const mask = (1n << BigInt(size)) - 1n;
  for (;;) {
    let p = (toBigInt(randomBytes(Math.ceil(size / 8))) & mask) | top | 1n;
    if (size === 1) p = 1n;
    if (add !== null) p = p - (p % add) + (rem ?? (safe ? 3n : 1n));
    if (p > mask || p < 2n) continue;
    if (!isProbablePrime(p)) continue;
    if (safe && !isProbablePrime((p - 1n) >> 1n)) continue;
    if (bigint) return p;
    let hex = p.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out.buffer;
  }
}
export function generatePrime(size, options, cb) {
  if (typeof options === 'function') [cb, options] = [options, {}];
  let r;
  try {
    r = generatePrimeSync(size, options);
  } catch (e) {
    return process.nextTick(cb, e);
  }
  process.nextTick(cb, null, r);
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

// ---------------------------------------------------------------- AES ciphers (./_aes.js)
const AES_MODES = ['ecb', 'cbc', 'cfb', 'ofb', 'ctr', 'gcm'];
const CIPHERS = new Map();
for (const bits of [128, 192, 256]) {
  for (const mode of AES_MODES) CIPHERS.set(`aes-${bits}-${mode}`, { bits, mode });
  CIPHERS.set(`aes${bits}`, { bits, mode: 'cbc' });
  CIPHERS.set(`id-aes${bits}-gcm`, { bits, mode: 'gcm' });
}
const GCM_TAG_LENGTHS = [4, 8, 12, 13, 14, 15, 16];
const cryptoError = (message, code, Ctor = Error) => Object.assign(new Ctor(message), code ? { code } : {});
const invalidTagLength = (n) => cryptoError(`Invalid authentication tag length: ${n}`, 'ERR_CRYPTO_INVALID_AUTH_TAG', TypeError);
const badDecrypt = () => cryptoError('error:1C800064:Provider routines::bad decrypt', 'ERR_OSSL_BAD_DECRYPT');
const wrongFinalLength = () => cryptoError('error:1C80006B:Provider routines::wrong final block length', 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH');
const unauthenticated = () => new Error('Unsupported state or unable to authenticate data');

class CipherBase extends Transform {
  constructor(decrypt, algorithm, key, iv, options) {
    super(options);
    const info = CIPHERS.get(String(algorithm).toLowerCase());
    if (!info) throw cryptoError('Unknown cipher', 'ERR_CRYPTO_UNKNOWN_CIPHER');
    key = bytes(key);
    if (key.length !== info.bits / 8) throw cryptoError('Invalid key length', 'ERR_CRYPTO_INVALID_KEYLEN', RangeError);
    iv = iv == null ? null : bytes(iv);
    const ivOk = info.mode === 'ecb' ? !iv || iv.length === 0 : info.mode === 'gcm' ? iv?.length > 0 : iv?.length === 16;
    if (!ivOk) throw cryptoError('Invalid initialization vector', 'ERR_CRYPTO_INVALID_IV', TypeError);
    this._decrypt = decrypt;
    this._mode = info.mode;
    this._key = expandKey(key);
    this._padding = true;
    this._done = false;
    this._pending = new Uint8Array(0); // ecb/cbc: bytes short of a block
    this._ks = new Uint8Array(16); // stream modes: keystream block, used up to _ksPos
    this._ksPos = 16;
    this._decoder = null;
    if (info.mode !== 'ecb') this._iv = Uint8Array.from(iv); // cbc/cfb: previous ciphertext; ofb: keystream; ctr/gcm: counter
    if (info.mode === 'gcm') {
      const tagLength = options?.authTagLength;
      if (tagLength !== undefined && !GCM_TAG_LENGTHS.includes(tagLength)) throw invalidTagLength(tagLength);
      this._tagLength = tagLength;
      const h = new Uint8Array(16);
      encryptBlock(this._key, h, 0, h, 0);
      if (iv.length === 12) {
        this._iv = new Uint8Array(16);
        this._iv.set(iv);
        this._iv[15] = 1;
      } else {
        const g = new Ghash(h);
        g.update(iv);
        this._iv = g.finish(0, iv.length);
      }
      this._j0 = this._iv.slice();
      this._incr32();
      this._ghash = new Ghash(h);
      this._aadLength = 0;
      this._length = 0;
      this._tag = null;
    }
  }
  _incr32() {
    for (let i = 15; i >= 12 && ++this._iv[i] === 256; i--) this._iv[i] = 0;
  }
  _blocks(data, n) {
    const res = new Uint8Array(n);
    const block = new Uint8Array(16);
    for (let off = 0; off < n; off += 16) {
      if (this._mode === 'ecb') {
        (this._decrypt ? decryptBlock : encryptBlock)(this._key, data, off, res, off);
      } else if (this._decrypt) {
        decryptBlock(this._key, data, off, block, 0);
        for (let i = 0; i < 16; i++) res[off + i] = block[i] ^ this._iv[i];
        this._iv = data.slice(off, off + 16);
      } else {
        for (let i = 0; i < 16; i++) block[i] = data[off + i] ^ this._iv[i];
        encryptBlock(this._key, block, 0, res, off);
        this._iv = res.slice(off, off + 16);
      }
    }
    return res;
  }
  _stream(data) {
    const res = new Uint8Array(data.length);
    const mode = this._mode;
    if (mode === 'gcm' && this._decrypt) this._ghash.update(data);
    for (let i = 0; i < data.length; i++) {
      if (this._ksPos === 16) {
        this._ksPos = 0;
        if (mode === 'ofb') {
          encryptBlock(this._key, this._iv, 0, this._iv, 0);
          this._ks.set(this._iv);
        } else {
          encryptBlock(this._key, this._iv, 0, this._ks, 0);
          if (mode === 'gcm') this._incr32();
          else if (mode === 'ctr') for (let j = 15; j >= 0 && ++this._iv[j] === 256; j--) this._iv[j] = 0;
        }
      }
      res[i] = data[i] ^ this._ks[this._ksPos];
      // cfb feeds the ciphertext back in as the next block to encrypt
      if (mode === 'cfb') this._iv[this._ksPos] = this._decrypt ? data[i] : res[i];
      this._ksPos++;
    }
    if (mode === 'gcm') {
      if (!this._decrypt) this._ghash.update(res);
      this._length += data.length;
    }
    return res;
  }
  _process(data) {
    if (this._mode !== 'ecb' && this._mode !== 'cbc') return this._stream(data);
    const all = new Uint8Array(this._pending.length + data.length);
    all.set(this._pending);
    all.set(data, this._pending.length);
    let n = all.length - (all.length % 16);
    // with padding, the last block may be the padding: decrypt it in final()
    if (this._decrypt && this._padding && n === all.length && n > 0) n -= 16;
    this._pending = all.slice(n);
    return this._blocks(all, n);
  }
  _out(buf, encoding) {
    buf = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
    if (!encoding || encoding === 'buffer') return buf;
    this._decoder ??= new StringDecoder(encoding);
    return this._decoder.write(buf);
  }
  update(data, inputEncoding, outputEncoding) {
    if (this._done) throw new Error('Trying to add data in unsupported state');
    return this._out(this._process(bytes(data, inputEncoding)), outputEncoding);
  }
  final(outputEncoding) {
    if (this._done) throw cryptoError('Invalid state', 'ERR_CRYPTO_INVALID_STATE');
    this._done = true;
    let res = new Uint8Array(0);
    const pending = this._pending;
    if (this._mode === 'gcm') {
      const tag = this._ghash.finish(this._aadLength, this._length);
      encryptBlock(this._key, this._j0, 0, this._j0, 0);
      for (let i = 0; i < 16; i++) tag[i] ^= this._j0[i];
      if (this._decrypt) {
        if (!this._tag || !timingSafeEqual(this._tag, tag.subarray(0, this._tag.length))) throw unauthenticated();
      } else this._tag = Buffer.from(tag.subarray(0, this._tagLength ?? 16));
    } else if (this._mode === 'ecb' || this._mode === 'cbc') {
      if (!this._padding) {
        if (pending.length) throw wrongFinalLength();
      } else if (this._decrypt) {
        if (pending.length !== 16) throw wrongFinalLength();
        const block = this._blocks(pending, 16);
        const pad = block[15];
        if (pad < 1 || pad > 16 || block.subarray(16 - pad).some((b) => b !== pad)) throw badDecrypt();
        res = block.subarray(0, 16 - pad);
      } else {
        const pad = 16 - pending.length;
        const block = new Uint8Array(16).fill(pad);
        block.set(pending);
        res = this._blocks(block, 16);
      }
    }
    const out = this._out(res, outputEncoding);
    return typeof out === 'string' ? out + this._decoder.end() : out;
  }
  setAutoPadding(autoPadding = true) {
    if (this._done) throw cryptoError('Invalid state for operation setAutoPadding', 'ERR_CRYPTO_INVALID_STATE');
    this._padding = !!autoPadding;
    return this;
  }
  setAAD(buffer) {
    if (this._mode !== 'gcm' || this._done || this._length) throw cryptoError('Invalid state for operation setAAD', 'ERR_CRYPTO_INVALID_STATE');
    buffer = bytes(buffer);
    this._ghash.update(buffer);
    this._ghash.pad();
    this._aadLength += buffer.length;
    return this;
  }
  _transform(chunk, enc, cb) {
    this.push(this.update(chunk, enc));
    cb();
  }
  _flush(cb) {
    try {
      this.push(this.final());
    } catch (e) {
      return cb(e);
    }
    cb();
  }
}
export class Cipheriv extends CipherBase {
  constructor(algorithm, key, iv, options) {
    super(false, algorithm, key, iv, options);
  }
  getAuthTag() {
    if (this._mode !== 'gcm' || !this._done) throw cryptoError('Invalid state for operation getAuthTag', 'ERR_CRYPTO_INVALID_STATE');
    return this._tag;
  }
}
export class Decipheriv extends CipherBase {
  constructor(algorithm, key, iv, options) {
    super(true, algorithm, key, iv, options);
  }
  setAuthTag(tag) {
    if (this._mode !== 'gcm' || this._done || this._tag) throw cryptoError('Invalid state for operation setAuthTag', 'ERR_CRYPTO_INVALID_STATE');
    tag = bytes(tag);
    if (!GCM_TAG_LENGTHS.includes(tag.length) || (this._tagLength !== undefined && tag.length !== this._tagLength)) throw invalidTagLength(tag.length);
    this._tag = Uint8Array.from(tag);
    return this;
  }
}
export function createCipheriv(algorithm, key, iv, options) {
  return new Cipheriv(algorithm, key, iv, options);
}
export function createDecipheriv(algorithm, key, iv, options) {
  return new Decipheriv(algorithm, key, iv, options);
}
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
// Present so that `import { X509Certificate } from 'node:crypto'` links; parsing certificates is not supported.
export class X509Certificate {
  constructor() {
    unsupported('X509Certificate')();
  }
}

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
  Hash, Hmac, KeyObject, createHash, createHmac, hash, getHashes, getCiphers, getCurves, randomBytes,
  randomFill, randomFillSync, randomUUID, randomUUIDv7, checkPrime, checkPrimeSync, generatePrime, generatePrimeSync, randomInt, getRandomValues, timingSafeEqual, pbkdf2, pbkdf2Sync, hkdf, hkdfSync,
  createSecretKey, Cipheriv, Decipheriv, createCipheriv, createDecipheriv, createSign, createVerify, sign, verify, generateKeyPair, generateKeyPairSync,
  createPrivateKey, createPublicKey, publicEncrypt, privateDecrypt, createECDH, createDiffieHellman, scrypt, scryptSync, X509Certificate,
  webcrypto, subtle, constants, getFips, setFips, secureHeapUsed,
};
export default crypto;
