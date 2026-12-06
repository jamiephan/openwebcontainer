// node:fs — backed by the kernel's virtual filesystem through synchronous syscalls.
// Callback and promise APIs are layered on top of the sync primitives.
import { Buffer } from './buffer.js';
import EventEmitter from './events.js';
import { Readable, Writable } from './stream.js';
import { sys, sysRaw, msg, on, ref, unref, macrotask } from '../runtime/rt.js';
import process from '../runtime/process-core.js';
import { globWalk } from './_glob.js';

export const constants = {
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
  UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4,
  UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7, S_IFMT: 61440, S_IFREG: 32768,
  S_IFDIR: 16384, S_IFCHR: 8192, S_IFBLK: 24576, S_IFIFO: 4096, S_IFLNK: 40960, S_IFSOCK: 49152,
  O_CREAT: 64, O_EXCL: 128, UV_FS_O_FILEMAP: 0, UV_FS_O_RANDOM: 0, UV_FS_O_SEQUENTIAL: 0,
  UV_FS_O_SHORT_LIVED: 0, UV_FS_O_TEMPORARY: 0, O_NOCTTY: 256, O_TRUNC: 512, O_APPEND: 1024,
  O_DIRECTORY: 65536, O_NOATIME: 262144, O_NOFOLLOW: 131072, O_SYNC: 1052672, O_DSYNC: 4096,
  O_DIRECT: 16384, O_NONBLOCK: 2048, S_IRWXU: 448, S_IRUSR: 256, S_IWUSR: 128, S_IXUSR: 64,
  S_IRWXG: 56, S_IRGRP: 32, S_IWGRP: 16, S_IXGRP: 8, S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2, S_IXOTH: 1,
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4, COPYFILE_FICLONE_FORCE: 4,
};
export const F_OK = 0, R_OK = 4, W_OK = 2, X_OK = 1;

function toPath(p, name = 'path') {
  if (p instanceof URL) {
    if (p.protocol !== 'file:') {
      const e = new TypeError('The URL must be of scheme file');
      e.code = 'ERR_INVALID_URL_SCHEME';
      throw e;
    }
    return decodeURIComponent(p.pathname);
  }
  if (typeof p === 'string') {
    if (p.startsWith('file://')) return decodeURIComponent(new URL(p).pathname);
    return absolute(p);
  }
  if (p instanceof Uint8Array) return absolute(Buffer.from(p).toString());
  const e = new TypeError(`The "${name}" argument must be of type string or an instance of Buffer or URL. Received ${p === null ? 'null' : typeof p}`);
  e.code = 'ERR_INVALID_ARG_TYPE';
  throw e;
}

function absolute(p) {
  if (p.startsWith('/')) return p;
  const cwd = process.cwd();
  return (cwd === '/' ? '' : cwd) + '/' + p;
}

function getEncoding(opts, def = undefined) {
  if (typeof opts === 'string') return opts;
  if (opts && typeof opts === 'object') return opts.encoding ?? def;
  return def;
}

function toBytes(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding || 'utf8');
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const e = new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.');
  e.code = 'ERR_INVALID_ARG_TYPE';
  throw e;
}

function decodeOut(bin, encoding) {
  const b = Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength);
  if (encoding && encoding !== 'buffer') return b.toString(encoding);
  return Buffer.from(b); // own copy
}

// ---------------------------------------------------------------------------
// Stats & Dirent
// ---------------------------------------------------------------------------

export class Stats {
  constructor(s) {
    this.dev = s.dev;
    this.mode = s.mode;
    this.nlink = s.nlink;
    this.uid = s.uid;
    this.gid = s.gid;
    this.rdev = s.rdev;
    this.blksize = s.blksize;
    this.ino = s.ino;
    this.size = s.size;
    this.blocks = s.blocks;
    this.atimeMs = s.atimeMs;
    this.mtimeMs = s.mtimeMs;
    this.ctimeMs = s.ctimeMs;
    this.birthtimeMs = s.birthtimeMs;
    this.atime = new Date(s.atimeMs);
    this.mtime = new Date(s.mtimeMs);
    this.ctime = new Date(s.ctimeMs);
    this.birthtime = new Date(s.birthtimeMs);
  }
  isFile() { return (this.mode & 0o170000) === 0o100000; }
  isDirectory() { return (this.mode & 0o170000) === 0o040000; }
  isSymbolicLink() { return (this.mode & 0o170000) === 0o120000; }
  isFIFO() { return (this.mode & 0o170000) === 0o010000; }
  isSocket() { return false; }
  isCharacterDevice() { return (this.mode & 0o170000) === 0o020000; }
  isBlockDevice() { return false; }
}

function bigintStats(s) {
  const b = new Stats(s);
  for (const k of ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks']) b[k] = BigInt(b[k]);
  for (const k of ['atime', 'mtime', 'ctime', 'birthtime']) {
    b[k + 'Ms'] = BigInt(Math.floor(s[k + 'Ms']));
    b[k + 'Ns'] = BigInt(Math.floor(s[k + 'Ms'] * 1e6));
  }
  const mode = Number(b.mode);
  b.isFile = () => (mode & 0o170000) === 0o100000;
  b.isDirectory = () => (mode & 0o170000) === 0o040000;
  b.isSymbolicLink = () => (mode & 0o170000) === 0o120000;
  return b;
}

export class Dirent {
  constructor(name, type, dir) {
    this.name = name;
    this.parentPath = dir; // dirent.path was removed in Node 24 (DEP0178)
    this._type = type;
  }
  isFile() { return this._type === 1; }
  isDirectory() { return this._type === 2; }
  isSymbolicLink() { return this._type === 3; }
  isFIFO() { return false; }
  isSocket() { return false; }
  isCharacterDevice() { return false; }
  isBlockDevice() { return false; }
}

// ---------------------------------------------------------------------------
// Synchronous API
// ---------------------------------------------------------------------------

export function existsSync(p) {
  try {
    return sys('exists', { path: toPath(p) });
  } catch {
    return false;
  }
}

export function statSync(p, opts = {}) {
  const path = toPath(p);
  if (opts.throwIfNoEntry === false) {
    try {
      const s = sys('stat', { path });
      return opts.bigint ? bigintStats(s) : new Stats(s);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined;
      throw e;
    }
  }
  const s = sys('stat', { path });
  return opts.bigint ? bigintStats(s) : new Stats(s);
}

export function lstatSync(p, opts = {}) {
  const path = toPath(p);
  try {
    const s = sys('stat', { path, lstat: true });
    return opts.bigint ? bigintStats(s) : new Stats(s);
  } catch (e) {
    if (opts.throwIfNoEntry === false && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return undefined;
    throw e;
  }
}

export function accessSync(p, mode) {
  sys('access', { path: toPath(p), mode });
}

export function readFileSync(p, opts) {
  const encoding = getEncoding(opts);
  if (typeof p === 'number') {
    const chunks = [];
    for (;;) {
      const { bin } = sysRaw('read', { fd: p, len: 1 << 20 });
      if (!bin.length) break;
      chunks.push(Buffer.from(bin));
    }
    const all = Buffer.concat(chunks);
    return encoding ? all.toString(encoding) : all;
  }
  const { bin } = sysRaw('readFile', { path: toPath(p) });
  return decodeOut(bin, encoding);
}

function flagOf(opts, def) {
  return (opts && typeof opts === 'object' && opts.flag) || def;
}

export function writeFileSync(p, data, opts) {
  const encoding = getEncoding(opts, 'utf8');
  if (typeof p === 'number') return writeSync(p, toBytes(data, encoding));
  sys('writeFile', { path: toPath(p), flag: flagOf(opts, 'w'), mode: opts?.mode }, toBytes(data, encoding));
}

export function appendFileSync(p, data, opts) {
  const encoding = getEncoding(opts, 'utf8');
  if (typeof p === 'number') return writeSync(p, toBytes(data, encoding));
  sys('writeFile', { path: toPath(p), flag: flagOf(opts, 'a') }, toBytes(data, encoding));
}

export function readdirSync(p, opts) {
  const path = toPath(p);
  const withTypes = opts && typeof opts === 'object' && opts.withFileTypes;
  const encoding = getEncoding(opts);
  const recursive = opts && typeof opts === 'object' && opts.recursive;
  const out = [];
  const walk = (dir, prefix) => {
    const entries = sys('readdir', { path: dir });
    for (const [name, type] of entries) {
      const rel = prefix ? prefix + '/' + name : name;
      if (withTypes) out.push(new Dirent(recursive ? name : name, type, dir));
      else out.push(encoding === 'buffer' ? Buffer.from(rel) : rel);
      if (recursive && type === 2) walk(dir.replace(/\/$/, '') + '/' + name, rel);
    }
  };
  walk(path, '');
  return out;
}

export function mkdirSync(p, opts) {
  const recursive = typeof opts === 'object' ? !!opts?.recursive : false;
  const first = sys('mkdir', { path: toPath(p), recursive });
  return recursive ? first ?? undefined : undefined;
}

export function mkdtempSync(prefix) {
  return sys('mkdtemp', { prefix: toPath(prefix) });
}

function tempSuffix() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const r = new Uint8Array(6);
  globalThis.crypto.getRandomValues(r);
  return [...r].map((x) => chars[x % chars.length]).join('');
}

/** Node 26: create and open (`wx`, 0o600) a uniquely named file. Returns `{ path, fd }`. */
export function mkstempSync(prefix) {
  const base = toPath(prefix, 'prefix');
  for (let i = 0; ; i++) {
    const path = base + tempSuffix();
    try {
      return { path, fd: openSync(path, 'wx', 0o600) };
    } catch (e) {
      if (e.code !== 'EEXIST' || i > 100) throw e;
    }
  }
}

/** Node 24.4+: mkdtemp whose result removes the directory on `using` disposal / `remove()`. */
export function mkdtempDisposableSync(prefix, options) {
  const path = mkdtempSync(prefix, options);
  const remove = () => rmSync(path, { recursive: true, force: true });
  return { path, remove, [Symbol.dispose]: remove };
}

export function openAsBlobSync(p, options = {}) {
  return new Blob([readFileSync(p)], { type: options?.type ?? '' });
}
export function openAsBlob(p, options) {
  try {
    return Promise.resolve(openAsBlobSync(p, options));
  } catch (e) {
    return Promise.reject(e);
  }
}

function globReaddir(dir) {
  try {
    return sys('readdir', { path: dir });
  } catch {
    return null;
  }
}
/** fs.globSync(pattern[, { cwd, exclude, withFileTypes }]) — stable in Node 24. */
export function globSync(pattern, options = {}) {
  return globWalk(globReaddir, pattern, options, process.cwd(), (name, type, dir) => new Dirent(name, type, dir));
}
export function glob(pattern, options, cb) {
  if (typeof options === 'function') [cb, options] = [options, {}];
  let r;
  try {
    r = globSync(pattern, options);
  } catch (e) {
    return process.nextTick(cb, e);
  }
  process.nextTick(cb, null, r);
}

export function rmdirSync(p, opts) {
  sys('rmdir', { path: toPath(p), recursive: !!opts?.recursive });
}

export function rmSync(p, opts = {}) {
  const path = toPath(p);
  if (!opts.recursive) {
    try {
      const st = sys('stat', { path, lstat: true });
      if (st.type === 'dir') {
        const e = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
        e.code = 'ERR_FS_EISDIR';
        e.errno = 21;
        e.syscall = 'rm';
        e.path = path;
        throw e;
      }
    } catch (e) {
      if (e.code === 'ENOENT' && opts.force) return;
      throw e;
    }
  }
  sys('rm', { path, recursive: !!opts.recursive, force: !!opts.force });
}

export function unlinkSync(p) {
  sys('unlink', { path: toPath(p) });
}

export function renameSync(a, b) {
  sys('rename', { from: toPath(a), to: toPath(b) });
}

export function copyFileSync(src, dst, mode = 0) {
  sys('copyFile', { src: toPath(src), dst: toPath(dst), mode });
}

export function cpSync(src, dst, opts = {}) {
  const s = toPath(src);
  const d = toPath(dst);
  if (opts.filter) {
    const walk = (from, to) => {
      if (!opts.filter(from, to)) return;
      const st = lstatSync(from);
      if (st.isDirectory()) {
        mkdirSync(to, { recursive: true });
        for (const n of readdirSync(from)) walk(from + '/' + n, to + '/' + n);
      } else if (st.isSymbolicLink()) {
        try { unlinkSync(to); } catch {}
        symlinkSync(readlinkSync(from), to);
      } else {
        if (opts.errorOnExist && existsSync(to) && !opts.force) {
          const e = new Error(`Target already exists: cp returned EEXIST (${to} already exists)`);
          e.code = 'ERR_FS_CP_EEXIST';
          throw e;
        }
        copyFileSync(from, to);
      }
    };
    return walk(s, d);
  }
  const st = statSync(s);
  if (st.isDirectory() && !opts.recursive) {
    const e = new Error(`Recursive option is required to copy a directory: cp returned EISDIR (${s} is a directory (not copied))`);
    e.code = 'ERR_FS_EISDIR';
    throw e;
  }
  sys('cp', { src: s, dst: d });
}

export function symlinkSync(target, p) {
  sys('symlink', { target: String(target instanceof URL ? target.pathname : target), path: toPath(p) });
}

export function readlinkSync(p, opts) {
  const r = sys('readlink', { path: toPath(p) });
  return getEncoding(opts) === 'buffer' ? Buffer.from(r) : r;
}

export function linkSync(existing, p) {
  sys('link', { existing: toPath(existing), new: toPath(p) });
}

export function realpathSync(p, opts) {
  const r = sys('realpath', { path: toPath(p) });
  return getEncoding(opts) === 'buffer' ? Buffer.from(r) : r;
}
realpathSync.native = realpathSync;

export function chmodSync(p, mode) {
  sys('chmod', { path: toPath(p), mode: typeof mode === 'string' ? parseInt(mode, 8) : mode });
}
export const lchmodSync = chmodSync;
export function chownSync() {}
export const lchownSync = chownSync;
export const fchownSync = chownSync;

const toMs = (t) => (t instanceof Date ? t.getTime() : typeof t === 'string' ? Number(t) * 1000 : Number(t) * 1000);
export function utimesSync(p, atime, mtime) {
  sys('utimes', { path: toPath(p), atime: toMs(atime), mtime: toMs(mtime) });
}
export const lutimesSync = utimesSync;

export function truncateSync(p, len = 0) {
  if (typeof p === 'number') return ftruncateSync(p, len);
  sys('truncate', { path: toPath(p), len });
}

// ----- file descriptors

function flagsToString(flags) {
  if (flags === undefined || flags === null) return 'r';
  return typeof flags === 'number' ? String(flags) : flags;
}

export function openSync(p, flags = 'r', mode) {
  return sys('open', { path: toPath(p), flags: flagsToString(flags), mode });
}

export function closeSync(fd) {
  fdKinds.delete(fd);
  sys('close', { fd });
}

export function readSync(fd, buffer, offsetOrOpts, length, position) {
  let offset = offsetOrOpts;
  if (offsetOrOpts && typeof offsetOrOpts === 'object') {
    ({ offset = 0, length = buffer.byteLength - offset, position = null } = offsetOrOpts);
  }
  offset = offset || 0;
  if (length === undefined) length = buffer.byteLength - offset;
  if (typeof position === 'bigint') position = Number(position);
  const { bin } = sysRaw('read', { fd, len: length, pos: typeof position === 'number' ? position : -1 });
  const target = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  target.set(bin, offset);
  return bin.length;
}

export function writeSync(fd, buffer, offsetOrOpts, length, position) {
  let bytes;
  if (typeof buffer === 'string') {
    // writeSync(fd, string[, position[, encoding]])
    const pos = offsetOrOpts;
    const encoding = length;
    bytes = Buffer.from(buffer, encoding || 'utf8');
    return sys('write', { fd, pos: typeof pos === 'number' ? pos : -1 }, bytes);
  }
  let offset = offsetOrOpts;
  if (offsetOrOpts && typeof offsetOrOpts === 'object') ({ offset = 0, length, position = null } = offsetOrOpts);
  offset = offset || 0;
  const u8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (length === undefined) length = u8.length - offset;
  bytes = u8.subarray(offset, offset + length);
  return sys('write', { fd, pos: typeof position === 'number' ? position : -1 }, bytes);
}

export function writevSync(fd, buffers, position) {
  let total = 0;
  for (const b of buffers) {
    total += writeSync(fd, b, 0, b.byteLength, typeof position === 'number' ? position + total : null);
  }
  return total;
}

export function readvSync(fd, buffers, position) {
  let total = 0;
  for (const b of buffers) {
    const n = readSync(fd, b, 0, b.byteLength, typeof position === 'number' ? position + total : null);
    total += n;
    if (n < b.byteLength) break;
  }
  return total;
}

export function fstatSync(fd, opts = {}) {
  const s = sys('fstat', { fd });
  return opts.bigint ? bigintStats(s) : new Stats(s);
}

export function ftruncateSync(fd, len = 0) {
  sys('ftruncate', { fd, len });
}

export function fsyncSync() {}
export const fdatasyncSync = fsyncSync;
export function fchmodSync() {}
export function futimesSync() {}

export function statfsSync() {
  return { type: 61267, bsize: 4096, blocks: 1e6, bfree: 5e5, bavail: 5e5, files: 1e6, ffree: 5e5 };
}

export class Dir {
  constructor(path, entries) {
    this.path = path;
    this._entries = entries;
    this._i = 0;
  }
  readSync() {
    return this._entries[this._i++] || null;
  }
  read(cb) {
    const v = this.readSync();
    if (cb) return void process.nextTick(cb, null, v);
    return Promise.resolve(v);
  }
  closeSync() {}
  close(cb) {
    if (cb) return void process.nextTick(cb, null);
    return Promise.resolve();
  }
  async *[Symbol.asyncIterator]() {
    let e;
    while ((e = this.readSync())) yield e;
  }
  *[Symbol.iterator]() {
    let e;
    while ((e = this.readSync())) yield e;
  }
}

export function opendirSync(p) {
  const path = toPath(p);
  return new Dir(path, readdirSync(path, { withFileTypes: true }));
}

// ---------------------------------------------------------------------------
// Callback API (runs the sync op, delivers the result on a later macrotask)
// ---------------------------------------------------------------------------

function callbackify(syncFn, { noResult = false } = {}) {
  return function (...args) {
    let cb = args[args.length - 1];
    if (typeof cb !== 'function') {
      const e = new TypeError('The "cb" argument must be of type function. Received ' + (cb === undefined ? 'undefined' : typeof cb));
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
    args.pop();
    let err = null;
    let result;
    try {
      result = syncFn(...args);
    } catch (e) {
      err = e;
    }
    ref();
    macrotask(() => {
      unref();
      if (err) cb(err);
      else if (noResult) cb(null);
      else cb(null, result);
    });
  };
}

export const stat = callbackify(statSync);
export const lstat = callbackify(lstatSync);
export const fstat = callbackify(fstatSync);
export const access = callbackify(accessSync, { noResult: true });
export const readFile = callbackify(readFileSync);
export const writeFile = callbackify(writeFileSync, { noResult: true });
export const appendFile = callbackify(appendFileSync, { noResult: true });
export const readdir = callbackify(readdirSync);
export const mkdir = callbackify(mkdirSync);
export const mkdtemp = callbackify(mkdtempSync);
export const rmdir = callbackify(rmdirSync, { noResult: true });
export const rm = callbackify(rmSync, { noResult: true });
export const unlink = callbackify(unlinkSync, { noResult: true });
export const rename = callbackify(renameSync, { noResult: true });
export const copyFile = callbackify(copyFileSync, { noResult: true });
export const cp = callbackify(cpSync, { noResult: true });
export const symlink = callbackify(symlinkSync, { noResult: true });
export const readlink = callbackify(readlinkSync);
export const link = callbackify(linkSync, { noResult: true });
export const realpath = callbackify(realpathSync);
realpath.native = realpath;
export const chmod = callbackify(chmodSync, { noResult: true });
export const lchmod = chmod;
export const chown = callbackify(chownSync, { noResult: true });
export const lchown = chown;
export const fchown = chown;
export const fchmod = callbackify(fchmodSync, { noResult: true });
export const utimes = callbackify(utimesSync, { noResult: true });
export const lutimes = utimes;
export const futimes = callbackify(futimesSync, { noResult: true });
export const truncate = callbackify(truncateSync, { noResult: true });
export const ftruncate = callbackify(ftruncateSync, { noResult: true });
export const open = callbackify(openSync);
export const close = function (fd, cb) {
  return callbackify(closeSync, { noResult: true })(fd, cb || (() => {}));
};
export const fsync = callbackify(fsyncSync, { noResult: true });
export const fdatasync = fsync;
export const opendir = callbackify(opendirSync);
export const statfs = callbackify(statfsSync);
export const writev = callbackify(writevSync);
export const readv = callbackify(readvSync);

export function exists(p, cb) {
  const r = existsSync(p);
  ref();
  macrotask(() => {
    unref();
    cb(r);
  });
}

const fdKinds = new Map();
let nextReadId = 1;
const pendingReads = new Map();
on('readResult', (m, bin) => {
  const p = pendingReads.get(m.id);
  if (!p) return;
  pendingReads.delete(m.id);
  unref();
  if (m.error) {
    const e = new Error(`${m.error}: read error`);
    e.code = m.error;
    e.syscall = 'read';
    return p.cb(e, 0, p.buffer);
  }
  const target = new Uint8Array(p.buffer.buffer, p.buffer.byteOffset, p.buffer.byteLength);
  target.set(bin.subarray(0, p.length), p.offset);
  p.cb(null, Math.min(bin.length, p.length), p.buffer);
});
function fdIsStream(fd) {
  if (!fdKinds.has(fd)) {
    let k = 'file';
    try {
      k = sys('fstat', { fd }).type;
    } catch {}
    fdKinds.set(fd, k);
  }
  return fdKinds.get(fd) !== 'file';
}

export function read(fd, buffer, offset, length, position, cb) {
  if (typeof buffer === 'function') {
    cb = buffer;
    buffer = Buffer.alloc(16384);
    offset = 0;
    length = buffer.length;
    position = null;
  } else if (typeof offset === 'function' || (offset && typeof offset === 'object' && typeof length === 'function')) {
    cb = typeof offset === 'function' ? offset : length;
    const o = typeof offset === 'object' ? offset : {};
    offset = o.offset || 0;
    length = o.length ?? buffer.byteLength - offset;
    position = o.position ?? null;
  }
  if (fdIsStream(fd)) {
    const id = nextReadId++;
    ref();
    pendingReads.set(id, { cb, buffer, offset: offset || 0, length: length ?? buffer.byteLength - (offset || 0) });
    msg('readAsync', { fd, len: length ?? buffer.byteLength - (offset || 0), id });
    return;
  }
  let err = null;
  let n = 0;
  try {
    n = readSync(fd, buffer, offset, length, position);
  } catch (e) {
    err = e;
  }
  ref();
  macrotask(() => {
    unref();
    cb(err, n, buffer);
  });
}

export function write(fd, buffer, ...rest) {
  const cb = rest.pop();
  let err = null;
  let n = 0;
  try {
    n = writeSync(fd, buffer, ...rest);
  } catch (e) {
    err = e;
  }
  ref();
  macrotask(() => {
    unref();
    cb(err, n, buffer);
  });
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

// ReadStream / WriteStream are ES5-style constructors like Node's: libraries such as graceful-fs
// (used by webpack) subclass them with `fs.WriteStream.apply(this, arguments)` and call them without `new`.
function openStream(stream) {
  if (stream.fd !== null) return;
  try {
    stream.fd = openSync(stream.path, stream.flags, stream.mode);
    process.nextTick(() => {
      stream.pending = false;
      stream.emit('open', stream.fd);
      stream.emit('ready');
    });
  } catch (e) {
    process.nextTick(() => stream.destroy(e));
  }
}
function destroyStream(err, cb) {
  if (this.fd !== null && this.fd > 2) {
    try {
      closeSync(this.fd);
    } catch {}
    this.fd = null;
  }
  cb(err);
}

export { ReadStream as FileReadStream, WriteStream as FileWriteStream };
export function ReadStream(path, opts) {
  if (!(this instanceof ReadStream)) return new ReadStream(path, opts);
  if (typeof opts === 'string') opts = { encoding: opts };
  opts = opts || {};
  Readable.call(this, { highWaterMark: opts.highWaterMark || 65536, encoding: opts.encoding, signal: opts.signal, emitClose: opts.emitClose !== false, autoDestroy: opts.autoClose !== false });
  this.path = path == null ? undefined : toPath(path);
  this.fd = opts.fd ?? null;
  this.flags = opts.flags || 'r';
  this.mode = opts.mode;
  this.start = opts.start;
  this.end = opts.end ?? Infinity;
  this.pos = this.start;
  this.bytesRead = 0;
  this.pending = true;
  openStream(this);
}
Object.setPrototypeOf(ReadStream.prototype, Readable.prototype);
Object.setPrototypeOf(ReadStream, Readable);
ReadStream.prototype._read = function (n) {
  if (this.fd === null || this.destroyed) return;
  let toRead = n;
  if (this.end !== Infinity) {
    const posNow = this.pos ?? this.bytesRead + (this.start || 0);
    toRead = Math.min(n, this.end - posNow + 1);
    if (toRead <= 0) return this.push(null);
  }
  try {
    const { bin } = sysRaw('read', { fd: this.fd, len: toRead, pos: typeof this.pos === 'number' ? this.pos : -1 });
    if (typeof this.pos === 'number') this.pos += bin.length;
    this.bytesRead += bin.length;
    macrotask(() => {
      if (this.destroyed) return;
      this.push(bin.length ? Buffer.from(bin) : null);
    });
  } catch (e) {
    this.destroy(e);
  }
};
ReadStream.prototype._destroy = destroyStream;
ReadStream.prototype.close = function (cb) {
  this.destroy();
  if (cb) this.once('close', cb);
};

export function WriteStream(path, opts) {
  if (!(this instanceof WriteStream)) return new WriteStream(path, opts);
  if (typeof opts === 'string') opts = { encoding: opts };
  opts = opts || {};
  Writable.call(this, { highWaterMark: opts.highWaterMark, decodeStrings: true, emitClose: opts.emitClose !== false, autoDestroy: opts.autoClose !== false });
  this.path = path == null ? undefined : toPath(path);
  this.fd = opts.fd ?? null;
  this.flags = opts.flags || 'w';
  this.mode = opts.mode;
  this.start = opts.start;
  this.pos = this.start;
  this.bytesWritten = 0;
  this.pending = true;
  openStream(this);
}
Object.setPrototypeOf(WriteStream.prototype, Writable.prototype);
Object.setPrototypeOf(WriteStream, Writable);
WriteStream.prototype._write = function (chunk, enc, cb) {
  try {
    const n = writeSync(this.fd, chunk, 0, chunk.length, typeof this.pos === 'number' ? this.pos : null);
    if (typeof this.pos === 'number') this.pos += n;
    this.bytesWritten += n;
    cb();
  } catch (e) {
    cb(e);
  }
};
WriteStream.prototype._destroy = destroyStream;
WriteStream.prototype.close = function (cb) {
  if (cb) this.once('close', cb);
  this.end();
};

export function createReadStream(path, opts) {
  return new ReadStream(path, opts);
}
export function createWriteStream(path, opts) {
  return new WriteStream(path, opts);
}

// ---------------------------------------------------------------------------
// Watching
// ---------------------------------------------------------------------------

const watchers = new Map();
on('watch', (m) => {
  const w = watchers.get(m.id);
  if (w) w._emit(m.event, m.filename);
});

export class FSWatcher extends EventEmitter {
  constructor(path, opts, listener) {
    super();
    this._encoding = opts.encoding;
    this._id = sys('watch', { path, recursive: !!opts.recursive });
    watchers.set(this._id, this);
    this._ref = opts.persistent !== false;
    if (this._ref) ref();
    if (listener) this.on('change', listener);
  }
  _emit(event, filename) {
    this.emit('change', event, this._encoding === 'buffer' ? Buffer.from(filename) : filename);
  }
  close() {
    if (this._id == null) return;
    sys('unwatch', { id: this._id });
    watchers.delete(this._id);
    this._id = null;
    if (this._ref) unref();
    this._ref = false;
    process.nextTick(() => this.emit('close'));
  }
  ref() {
    if (!this._ref && this._id != null) {
      this._ref = true;
      ref();
    }
    return this;
  }
  unref() {
    if (this._ref) {
      this._ref = false;
      unref();
    }
    return this;
  }
}

export function watch(p, opts, listener) {
  if (typeof opts === 'function') {
    listener = opts;
    opts = {};
  }
  if (typeof opts === 'string') opts = { encoding: opts };
  return new FSWatcher(toPath(p), opts || {}, listener);
}

const statWatchers = new Map();
export function watchFile(p, opts, listener) {
  if (typeof opts === 'function') {
    listener = opts;
    opts = {};
  }
  const path = toPath(p);
  const interval = opts?.interval ?? 5007;
  let entry = statWatchers.get(path);
  if (!entry) {
    const zero = new Stats({ dev: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, blksize: 0, ino: 0, size: 0, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 });
    let prev = statSync(path, { throwIfNoEntry: false }) || zero;
    const emitter = new EventEmitter();
    const timer = globalThis.setInterval(() => {
      const cur = statSync(path, { throwIfNoEntry: false }) || zero;
      if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size || cur.ino !== prev.ino) {
        const old = prev;
        prev = cur;
        emitter.emit('change', cur, old);
      }
    }, interval);
    if (opts?.persistent === false) timer.unref?.();
    entry = { emitter, timer };
    statWatchers.set(path, entry);
  }
  entry.emitter.on('change', listener);
  return entry.emitter;
}

export function unwatchFile(p, listener) {
  const path = toPath(p);
  const entry = statWatchers.get(path);
  if (!entry) return;
  if (listener) entry.emitter.off('change', listener);
  else entry.emitter.removeAllListeners('change');
  if (entry.emitter.listenerCount('change') === 0) {
    globalThis.clearInterval(entry.timer);
    statWatchers.delete(path);
  }
}

// ---------------------------------------------------------------------------
// Promises API
// ---------------------------------------------------------------------------

function promisify(fn) {
  return (...args) =>
    new Promise((resolve, reject) => {
      let r;
      try {
        r = fn(...args);
      } catch (e) {
        return reject(e);
      }
      resolve(r);
    });
}

export class FileHandle extends EventEmitter {
  constructor(fd) {
    super();
    this.fd = fd;
  }
  async read(buffer, offset, length, position) {
    if (!buffer || (typeof buffer === 'object' && !ArrayBuffer.isView(buffer))) {
      const o = buffer || {};
      buffer = o.buffer || Buffer.alloc(16384);
      offset = o.offset || 0;
      length = o.length ?? buffer.byteLength - offset;
      position = o.position ?? null;
    }
    const bytesRead = readSync(this.fd, buffer, offset || 0, length ?? buffer.byteLength - (offset || 0), position);
    return { bytesRead, buffer };
  }
  async write(data, ...rest) {
    const bytesWritten = writeSync(this.fd, data, ...rest);
    return { bytesWritten, buffer: data };
  }
  async readFile(opts) {
    return readFileSync(this.fd, opts);
  }
  async writeFile(data, opts) {
    writeSync(this.fd, toBytes(data, getEncoding(opts, 'utf8')));
  }
  async appendFile(data, opts) {
    return this.writeFile(data, opts);
  }
  async stat(opts) {
    return fstatSync(this.fd, opts);
  }
  async truncate(len) {
    ftruncateSync(this.fd, len);
  }
  async sync() {}
  async datasync() {}
  async chmod() {}
  async chown() {}
  async utimes() {}
  async close() {
    if (this.fd !== -1) {
      closeSync(this.fd);
      this.fd = -1;
      this.emit('close');
    }
  }
  async writev(buffers, position) {
    return { bytesWritten: writevSync(this.fd, buffers, position), buffers };
  }
  async readv(buffers, position) {
    return { bytesRead: readvSync(this.fd, buffers, position), buffers };
  }
  createReadStream(opts = {}) {
    return new ReadStream(null, { ...opts, fd: this.fd });
  }
  createWriteStream(opts = {}) {
    return new WriteStream(null, { ...opts, fd: this.fd });
  }
  readLines(opts) {
    return globalThis.__owc_builtin('readline').createInterface({ input: this.createReadStream(opts), crlfDelay: Infinity });
  }
  readableWebStream() {
    return Readable.toWeb(this.createReadStream());
  }
  async [Symbol.asyncDispose]() {
    await this.close();
  }
}

export const promises = {
  access: promisify(accessSync),
  appendFile: promisify((p, d, o) => (p instanceof FileHandle ? appendFileSync(p.fd, d, o) : appendFileSync(p, d, o))),
  chmod: promisify(chmodSync),
  chown: promisify(chownSync),
  lchown: promisify(chownSync),
  lchmod: promisify(chmodSync),
  copyFile: promisify(copyFileSync),
  cp: promisify(cpSync),
  link: promisify(linkSync),
  lstat: promisify(lstatSync),
  lutimes: promisify(utimesSync),
  mkdir: promisify(mkdirSync),
  mkdtemp: promisify(mkdtempSync),
  open: promisify((p, flags, mode) => new FileHandle(openSync(p, flags, mode))),
  opendir: promisify(opendirSync),
  readdir: promisify(readdirSync),
  readFile: promisify((p, o) => (p instanceof FileHandle ? readFileSync(p.fd, o) : readFileSync(p, o))),
  readlink: promisify(readlinkSync),
  realpath: promisify(realpathSync),
  rename: promisify(renameSync),
  rm: promisify(rmSync),
  rmdir: promisify(rmdirSync),
  stat: promisify(statSync),
  statfs: promisify(statfsSync),
  symlink: promisify(symlinkSync),
  truncate: promisify(truncateSync),
  unlink: promisify(unlinkSync),
  utimes: promisify(utimesSync),
  writeFile: promisify((p, d, o) => (p instanceof FileHandle ? writeFileSync(p.fd, d, o) : writeFileSync(p, d, o))),
  watch(p, opts = {}) {
    const w = watch(p, { ...opts, persistent: opts.persistent !== false });
    const queue = [];
    let wake = null;
    w.on('change', (eventType, filename) => {
      queue.push({ eventType, filename });
      wake?.();
    });
    opts.signal?.addEventListener('abort', () => {
      w.close();
      wake?.();
    });
    return {
      async *[Symbol.asyncIterator]() {
        while (w._id != null) {
          if (!queue.length) await new Promise((r) => (wake = r));
          wake = null;
          while (queue.length) yield queue.shift();
        }
      },
    };
  },
  glob(pattern, options) {
    const list = globSync(pattern, options);
    return (async function* () {
      yield* list;
    })();
  },
  mkstemp: promisify((prefix) => {
    const { path, fd } = mkstempSync(prefix);
    return Object.assign(Object.create(null), { path, handle: new FileHandle(fd) });
  }),
  mkdtempDisposable: promisify((prefix, options) => {
    const path = mkdtempSync(prefix, options);
    const remove = async () => rmSync(path, { recursive: true, force: true });
    return Object.assign(Object.create(null), { path, remove, [Symbol.asyncDispose]: remove });
  }),
  constants,
  FileHandle,
};

// fs.F_OK/R_OK/W_OK/X_OK were removed from the module in Node 24 (DEP0176); use fs.constants.
const fs = {
  constants, Stats, Dirent, Dir, ReadStream, WriteStream, FSWatcher, FileHandle,
  existsSync, statSync, lstatSync, accessSync, readFileSync, writeFileSync, appendFileSync, readdirSync,
  mkdirSync, mkdtempSync, rmdirSync, rmSync, unlinkSync, renameSync, copyFileSync, cpSync, symlinkSync,
  readlinkSync, linkSync, realpathSync, chmodSync, lchmodSync, chownSync, lchownSync, fchownSync,
  utimesSync, lutimesSync, truncateSync, openSync, closeSync, readSync, writeSync, writevSync, readvSync,
  fstatSync, ftruncateSync, fsyncSync, fdatasyncSync, fchmodSync, futimesSync, opendirSync, statfsSync,
  stat, lstat, fstat, access, readFile, writeFile, appendFile, readdir, mkdir, mkdtemp, rmdir, rm, unlink,
  rename, copyFile, cp, symlink, readlink, link, realpath, chmod, lchmod, chown, lchown, fchown, fchmod,
  utimes, lutimes, futimes, truncate, ftruncate, open, close, fsync, fdatasync, opendir, statfs, writev,
  readv, exists, read, write, createReadStream, createWriteStream, watch, watchFile, unwatchFile, promises,
  glob, globSync, mkstempSync, mkdtempDisposableSync, openAsBlob, openAsBlobSync,
  mkstemp: callbackify(mkstempSync),
  FileReadStream: ReadStream, FileWriteStream: WriteStream,
};
export default fs;
