// The archive format of TeaVM's class libraries (org.teavm.compiler.bootstrap.ArchiveReader), once
// decompressed: name length (2 bytes), name, data length (4 bytes), data, repeated.
import { concat } from './classfile.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function readArchive(b) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const files = new Map();
  for (let p = 0; p < b.length; ) {
    const nameEnd = p + 2 + view.getInt16(p);
    const start = nameEnd + 4;
    const end = start + view.getInt32(nameEnd);
    files.set(dec.decode(b.subarray(p + 2, nameEnd)), b.subarray(start, end));
    p = end;
  }
  return files;
}

export function writeArchive(files) {
  const parts = [];
  for (const [name, data] of files) {
    const n = enc.encode(name);
    const head = new Uint8Array(2 + n.length + 4);
    const view = new DataView(head.buffer);
    view.setInt16(0, n.length);
    head.set(n, 2);
    view.setInt32(2 + n.length, data.length);
    parts.push(head, data);
  }
  return concat(parts);
}
