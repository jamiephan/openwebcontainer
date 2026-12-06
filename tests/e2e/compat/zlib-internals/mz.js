// Mirrors minizlib: stub close() around each synchronous _processChunk call.
const zlib = require('zlib');
const src = Buffer.from('hello '.repeat(2000));
const gz = zlib.gzipSync(src);
function proc(z, chunk, flag) {
  const h = z._handle, hc = h.close; h.close = () => {};
  const zc = z.close; z.close = () => {};
  try { return z._processChunk(chunk, flag); } finally { z._handle = h; h.close = hc; z.close = zc; }
}
const g = new zlib.Gunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
console.log('handle.close', typeof g._handle.close);
const out = [proc(g, gz.subarray(0, 100), zlib.constants.Z_NO_FLUSH), proc(g, gz.subarray(100), zlib.constants.Z_SYNC_FLUSH), proc(g, Buffer.alloc(0), zlib.constants.Z_FINISH)];
const all = Buffer.concat(out.flatMap((r) => (r == null ? [] : Array.isArray(r) ? r : [r])));
console.log('roundtrip', all.equals(src), all.length);
const d = new zlib.Deflate();
console.log('deflate', zlib.inflateSync(Buffer.concat([].concat(proc(d, src, zlib.constants.Z_FINISH)))).equals(src));
