// node:zlib — deflate/inflate/gzip/gunzip/raw/unzip implemented in Rust (flate2 via WASM),
// available both synchronously and as Transform streams. Brotli uses the browser's
// CompressionStream where available (async only).
import { Transform } from './stream.js';
import { Buffer } from './buffer.js';
import { rt } from '../runtime/rt.js';
import process from '../runtime/process-core.js';

export const constants = {
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5, Z_OK: 0,
  Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4,
  Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6, Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1, Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0,
  ZLIB_VERNUM: 4865, DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7,
  BROTLI_DECODE: 8, BROTLI_ENCODE: 9, Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384, Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9,
  Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1, BROTLI_OPERATION_PROCESS: 0,
  BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0,
  BROTLI_MODE_TEXT: 1, BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11,
  BROTLI_DEFAULT_QUALITY: 11, BROTLI_PARAM_SIZE_HINT: 5,
};
Object.assign(constants, {});

function input(buf) {
  if (typeof buf === 'string') return Buffer.from(buf);
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw Object.assign(new TypeError('The "buffer" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer.'), { code: 'ERR_INVALID_ARG_TYPE' });
}

function zerror(e) {
  const err = new Error(e?.message || String(e));
  err.errno = -3;
  err.code = 'Z_DATA_ERROR';
  return err;
}

class ZlibBase extends Transform {
  constructor(mode, opts = {}) {
    super({ ...opts, decodeStrings: true });
    this._mode = mode;
    this._level = opts.level ?? -1;
    this._z = new rt.wasm.ZStream(mode, this._level);
    this.bytesWritten = 0;
    this._finishFlush = opts.finishFlush ?? constants.Z_FINISH;
    // Node internals that libraries such as minizlib (tar, npm, cacache) reach into.
    this._handle = { close() {}, reset: () => this.reset(), params() {}, setAllocator() {} };
  }
  /**
   * Node's synchronous chunk processor: compress/decompress `chunk` with `flushFlag` and return
   * the output (async when `cb` is given: output is pushed, then `cb()`).
   */
  _processChunk(chunk, flushFlag, cb) {
    const data = input(chunk ?? Buffer.alloc(0));
    let out;
    try {
      this.bytesWritten += data.length;
      const parts = [];
      const o = this._z.push(data);
      if (o.length) parts.push(o);
      if (flushFlag === constants.Z_FINISH) {
        try {
          const f = this._z.finish();
          if (f.length) parts.push(f);
        } catch (e) {
          if (this._finishFlush !== constants.Z_SYNC_FLUSH) throw e;
        }
      } else if (flushFlag && flushFlag !== constants.Z_NO_FLUSH) {
        const f = this._z.flush();
        if (f.length) parts.push(f);
      }
      out = parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts.map((p) => Buffer.from(p)));
    } catch (e) {
      const err = zerror(e);
      if (cb) return process.nextTick(cb, err);
      throw err;
    }
    if (!cb) return out;
    if (out.length) this.push(out);
    process.nextTick(cb);
  }
  _transform(chunk, enc, cb) {
    try {
      this.bytesWritten += chunk.length;
      const o = this._z.push(chunk);
      if (o.length) this.push(Buffer.from(o));
      cb();
    } catch (e) {
      cb(zerror(e));
    }
  }
  _flush(cb) {
    try {
      const o = this._z.finish();
      if (o.length) this.push(Buffer.from(o));
      cb();
    } catch (e) {
      if (this._finishFlush === constants.Z_SYNC_FLUSH) return cb();
      cb(zerror(e));
    }
  }
  flush(kind, cb) {
    if (typeof kind === 'function') cb = kind;
    try {
      const o = this._z.flush();
      if (o.length) this.push(Buffer.from(o));
    } catch {}
    if (cb) process.nextTick(cb);
  }
  params(level, strategy, cb) {
    if (cb) process.nextTick(cb);
  }
  reset() {
    this._z = new rt.wasm.ZStream(this._mode, this._level);
  }
  close(cb) {
    if (cb) process.nextTick(cb);
    this.destroy();
  }
}

export class Deflate extends ZlibBase { constructor(o) { super('deflate', o); } }
export class Inflate extends ZlibBase { constructor(o) { super('inflate', o); } }
export class Gzip extends ZlibBase { constructor(o) { super('gzip', o); } }
export class Gunzip extends ZlibBase { constructor(o) { super('gunzip', o); } }
export class DeflateRaw extends ZlibBase { constructor(o) { super('deflateRaw', o); } }
export class InflateRaw extends ZlibBase { constructor(o) { super('inflateRaw', o); } }
export class Unzip extends ZlibBase { constructor(o) { super('unzip', o); } }

class BrotliBase extends Transform {
  constructor(kind) {
    super();
    const Ctor = kind === 'compress' ? globalThis.CompressionStream : globalThis.DecompressionStream;
    let ts;
    try {
      ts = new Ctor('brotli');
    } catch {
      throw Object.assign(new Error('Brotli is not supported by this browser'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
    }
    this._writer = ts.writable.getWriter();
    const reader = ts.readable.getReader();
    this._done = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.push(Buffer.from(value));
      }
    })();
  }
  _transform(chunk, enc, cb) {
    this._writer.write(chunk).then(() => cb(), cb);
  }
  _flush(cb) {
    this._writer.close().then(() => this._done).then(() => cb(), cb);
  }
}
export class BrotliCompress extends BrotliBase { constructor() { super('compress'); } }
export class BrotliDecompress extends BrotliBase { constructor() { super('decompress'); } }

const mk = (C) => (o) => new C(o);
export const createDeflate = mk(Deflate);
export const createInflate = mk(Inflate);
export const createGzip = mk(Gzip);
export const createGunzip = mk(Gunzip);
export const createDeflateRaw = mk(DeflateRaw);
export const createInflateRaw = mk(InflateRaw);
export const createUnzip = mk(Unzip);
export const createBrotliCompress = mk(BrotliCompress);
export const createBrotliDecompress = mk(BrotliDecompress);

function sync(mode) {
  return (buf, opts = {}) => {
    try {
      return Buffer.from(rt.wasm.zlib(mode, input(buf), opts.level ?? -1));
    } catch (e) {
      throw zerror(e);
    }
  };
}
function async(fn) {
  return (buf, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    let r;
    try {
      r = fn(buf, opts);
    } catch (e) {
      return process.nextTick(cb, e);
    }
    process.nextTick(cb, null, r);
  };
}

export const deflateSync = sync('deflate');
export const inflateSync = sync('inflate');
export const gzipSync = sync('gzip');
export const gunzipSync = sync('gunzip');
export const deflateRawSync = sync('deflateRaw');
export const inflateRawSync = sync('inflateRaw');
export const unzipSync = sync('unzip');
export const deflate = async(deflateSync);
export const inflate = async(inflateSync);
export const gzip = async(gzipSync);
export const gunzip = async(gunzipSync);
export const deflateRaw = async(deflateRawSync);
export const inflateRaw = async(inflateRawSync);
export const unzip = async(unzipSync);
const noBrotliSync = () => {
  throw Object.assign(new Error('Synchronous brotli is not supported in OpenWebContainer'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
};
export const brotliCompressSync = noBrotliSync;
export const brotliDecompressSync = noBrotliSync;
function brotliAsync(Ctor) {
  return (buf, opts, cb) => {
    if (typeof opts === 'function') cb = opts;
    const t = new Ctor();
    const chunks = [];
    t.on('data', (c) => chunks.push(c));
    t.on('end', () => cb(null, Buffer.concat(chunks)));
    t.on('error', cb);
    t.end(input(buf));
  };
}
export const brotliCompress = brotliAsync(BrotliCompress);
export const brotliDecompress = brotliAsync(BrotliDecompress);
export function crc32(data, value = 0) {
  let crc = ~value >>> 0;
  const b = input(data);
  for (let i = 0; i < b.length; i++) {
    crc ^= b[i];
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

let crc32cTable;
/** CRC-32C (Castagnoli), Node 26; `value` continues a previous checksum like crc32(). */
export function crc32c(data, value = 0) {
  if (!crc32cTable) {
    crc32cTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
      crc32cTable[n] = c >>> 0;
    }
  }
  let crc = ~value >>> 0;
  const b = input(data);
  for (let i = 0; i < b.length; i++) crc = crc32cTable[(crc ^ b[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

const zlib = {
  crc32c,
  constants, Deflate, Inflate, Gzip, Gunzip, DeflateRaw, InflateRaw, Unzip, BrotliCompress, BrotliDecompress,
  createDeflate, createInflate, createGzip, createGunzip, createDeflateRaw, createInflateRaw, createUnzip,
  createBrotliCompress, createBrotliDecompress, deflateSync, inflateSync, gzipSync, gunzipSync, deflateRawSync,
  inflateRawSync, unzipSync, deflate, inflate, gzip, gunzip, deflateRaw, inflateRaw, unzip, brotliCompressSync,
  brotliDecompressSync, brotliCompress, brotliDecompress, crc32, codes: { Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6 },
};
for (const [k, v] of Object.entries(constants)) if (k.startsWith('Z_')) zlib[k] = v;
export default zlib;
