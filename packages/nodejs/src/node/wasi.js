// node:wasi — WASI preview1 (`wasi_snapshot_preview1` / `wasi_unstable`) implemented in JavaScript
// on top of the container's synchronous fs, like Node's uvwasi. WASI file descriptors are a table of
// their own: 0-2 map to the process' stdio, preopened directories follow, files opened by the
// program are backed by kernel fds, and directories are tracked by path.
import * as fs from './fs.js';
import process from '../runtime/process-core.js';
import { sys } from '../runtime/rt.js';

const kStarted = Symbol('kStarted');
const kInstance = Symbol('kInstance');
const kExitCode = Symbol('kExitCode');
const kSetMemory = Symbol('kSetMemory');
const kBindingName = Symbol('kBindingName');
const kExit = Symbol('kExit');

// WASI errno values
const E = {
  SUCCESS: 0, '2BIG': 1, ACCES: 2, ADDRINUSE: 3, ADDRNOTAVAIL: 4, AFNOSUPPORT: 5, AGAIN: 6, ALREADY: 7,
  BADF: 8, BADMSG: 9, BUSY: 10, CANCELED: 11, CHILD: 12, CONNABORTED: 13, CONNREFUSED: 14, CONNRESET: 15,
  DEADLK: 16, DESTADDRREQ: 17, DOM: 18, DQUOT: 19, EXIST: 20, FAULT: 21, FBIG: 22, HOSTUNREACH: 23,
  IDRM: 24, ILSEQ: 25, INPROGRESS: 26, INTR: 27, INVAL: 28, IO: 29, ISCONN: 30, ISDIR: 31, LOOP: 32,
  MFILE: 33, MLINK: 34, MSGSIZE: 35, MULTIHOP: 36, NAMETOOLONG: 37, NETDOWN: 38, NETRESET: 39,
  NETUNREACH: 40, NFILE: 41, NOBUFS: 42, NODEV: 43, NOENT: 44, NOEXEC: 45, NOLCK: 46, NOLINK: 47,
  NOMEM: 48, NOMSG: 49, NOPROTOOPT: 50, NOSPC: 51, NOSYS: 52, NOTCONN: 53, NOTDIR: 54, NOTEMPTY: 55,
  NOTRECOVERABLE: 56, NOTSOCK: 57, NOTSUP: 58, NOTTY: 59, NXIO: 60, OVERFLOW: 61, OWNERDEAD: 62,
  PERM: 63, PIPE: 64, RANGE: 65, ROFS: 66, SPIPE: 67, SRCH: 68, STALE: 69, TIMEDOUT: 70, TXTBSY: 71,
  XDEV: 72, NOTCAPABLE: 76,
};
const FT = { UNKNOWN: 0, BLOCK_DEVICE: 1, CHARACTER_DEVICE: 2, DIRECTORY: 3, REGULAR_FILE: 4, SOCKET_DGRAM: 5, SOCKET_STREAM: 6, SYMBOLIC_LINK: 7 };
const OFLAGS = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };
const FDFLAGS = { APPEND: 1, DSYNC: 2, NONBLOCK: 4, RSYNC: 8, SYNC: 16 };
const FSTFLAGS = { ATIM: 1, ATIM_NOW: 2, MTIM: 4, MTIM_NOW: 8 };
const RIGHTS_ALL = (1n << 30n) - 1n;
const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_WRITE = 1n << 6n;

class WasiError extends Error {
  constructor(errno) {
    super('wasi errno ' + errno);
    this.errno = errno;
  }
}
const fail = (errno) => {
  throw new WasiError(errno);
};

function errnoOf(err) {
  if (err instanceof WasiError) return err.errno;
  const code = err && typeof err.code === 'string' ? err.code.replace(/^E/, '') : '';
  return E[code] ?? E.IO;
}

const posix = {
  normalize(p) {
    const abs = p.startsWith('/');
    const out = [];
    for (const seg of p.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length && out[out.length - 1] !== '..') out.pop();
        else if (!abs) out.push('..');
      } else out.push(seg);
    }
    return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
  },
  join: (a, b) => (b.startsWith('/') ? b : posix.normalize(a + '/' + b)),
};

function invalidArg(name, expected, value) {
  const e = new TypeError(`The "${name}" argument must be ${expected}. Received ${value === null ? 'null' : typeof value === 'object' ? 'an instance of ' + (value.constructor?.name || 'Object') : `type ${typeof value} (${String(value)})`}`);
  e.code = 'ERR_INVALID_ARG_TYPE';
  return e;
}

const statFt = (st) => (st.isDirectory() ? FT.DIRECTORY : st.isSymbolicLink() ? FT.SYMBOLIC_LINK : st.isCharacterDevice() ? FT.CHARACTER_DEVICE : st.isFIFO() ? FT.UNKNOWN : FT.REGULAR_FILE);
const direntFt = (t) => (t === 2 ? FT.DIRECTORY : t === 3 ? FT.SYMBOLIC_LINK : FT.REGULAR_FILE);
const ns = (ms) => BigInt(Math.round(ms * 1e6));

export class WASI {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') throw invalidArg('options', 'of type object', options);
    let binding;
    if (options.version === 'unstable') binding = 'wasi_unstable';
    else if (options.version === 'preview1') binding = 'wasi_snapshot_preview1';
    else if (typeof options.version !== 'string') throw invalidArg('options.version', 'of type string', options.version);
    else {
      const e = new TypeError(`The property 'options.version' must be one of: 'unstable', 'preview1'. Received '${options.version}'`);
      e.code = 'ERR_INVALID_ARG_VALUE';
      throw e;
    }
    if (options.args !== undefined && !Array.isArray(options.args)) throw invalidArg('options.args', 'an instance of Array', options.args);
    if (options.env !== undefined && (options.env === null || typeof options.env !== 'object')) throw invalidArg('options.env', 'of type object', options.env);
    if (options.preopens !== undefined && (options.preopens === null || typeof options.preopens !== 'object')) throw invalidArg('options.preopens', 'of type object', options.preopens);
    if (options.returnOnExit !== undefined && typeof options.returnOnExit !== 'boolean') throw invalidArg('options.returnOnExit', 'of type boolean', options.returnOnExit);
    for (const k of ['stdin', 'stdout', 'stderr']) {
      if (options[k] !== undefined && !Number.isInteger(options[k])) throw invalidArg(`options.${k}`, 'of type number', options[k]);
    }
    this[kBindingName] = binding;
    this[kStarted] = false;
    this[kExitCode] = 0;
    this[kInstance] = undefined;
    const returnOnExit = options.returnOnExit ?? true;
    const args = (options.args || []).map(String);
    const env = Object.entries(options.env || {}).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`);
    const state = new WasiState(args, env, options, returnOnExit, this);
    this[kSetMemory] = (m) => (state.memory = m);
    this.wasiImport = state.imports();
  }

  getImportObject() {
    return { [this[kBindingName]]: this.wasiImport };
  }

  #prepare(instance, method) {
    if (instance === null || typeof instance !== 'object') throw invalidArg('instance', 'of type object', instance);
    const exports = instance.exports;
    if (exports === null || typeof exports !== 'object') throw invalidArg('instance.exports', 'of type object', exports);
    if (this[kStarted]) {
      const e = new Error('WASI instance has already started');
      e.code = 'ERR_WASI_ALREADY_STARTED';
      throw e;
    }
    const memory = exports.memory;
    if (!(memory instanceof WebAssembly.Memory)) throw invalidArg('instance.exports.memory', 'an instance of WebAssembly.Memory', memory);
    if (method === 'start') {
      if (typeof exports._start !== 'function') throw invalidArg('instance.exports._start', 'of type function', exports._start);
      if (exports._initialize !== undefined) throw invalidArg('instance.exports._initialize', 'undefined', exports._initialize);
    } else if (exports._start !== undefined) {
      throw invalidArg('instance.exports._start', 'undefined', exports._start);
    } else if (exports._initialize !== undefined && typeof exports._initialize !== 'function') {
      throw invalidArg('instance.exports._initialize', 'of type function', exports._initialize);
    }
    this[kStarted] = true;
    this[kInstance] = instance;
    this[kSetMemory](memory);
    return exports;
  }

  start(instance) {
    const exports = this.#prepare(instance, 'start');
    try {
      exports._start();
    } catch (e) {
      if (e !== kExit) throw e;
    }
    return this[kExitCode];
  }

  initialize(instance) {
    const exports = this.#prepare(instance, 'initialize');
    if (typeof exports._initialize === 'function') exports._initialize();
  }
}

class WasiState {
  constructor(args, env, options, returnOnExit, owner) {
    this.args = args;
    this.env = env;
    this.returnOnExit = returnOnExit;
    this.owner = owner;
    this.memory = null;
    this.fds = new Map();
    const stdio = [options.stdin ?? 0, options.stdout ?? 1, options.stderr ?? 2];
    stdio.forEach((real, i) => this.fds.set(i, { kind: 'stdio', real, rights: RIGHTS_ALL, flags: 0 }));
    let next = 3;
    for (const [virt, real] of Object.entries(options.preopens || {})) {
      const realPath = posix.normalize(absolute(String(real)));
      this.fds.set(next++, { kind: 'dir', path: realPath, root: realPath, preopen: String(virt), rights: RIGHTS_ALL, flags: 0 });
    }
    this.nextFd = next;
  }

  get view() {
    return new DataView(this.memory.buffer);
  }
  get u8() {
    return new Uint8Array(this.memory.buffer);
  }

  // Strings must be copied out of (possibly shared) wasm memory before decoding.
  str(ptr, len) {
    return new TextDecoder().decode(this.u8.slice(ptr, ptr + len));
  }
  writeBytes(ptr, bytes) {
    this.u8.set(bytes, ptr);
  }

  fd(n) {
    const f = this.fds.get(n);
    if (!f) fail(E.BADF);
    return f;
  }

  allocFd(entry) {
    let n = this.nextFd;
    while (this.fds.has(n)) n++;
    this.nextFd = n + 1;
    this.fds.set(n, entry);
    return n;
  }

  /** Resolve `path` relative to directory fd `dirfd`, refusing to escape its preopen. */
  resolve(dirfd, path) {
    const dir = this.fd(dirfd);
    if (dir.kind !== 'dir') fail(E.NOTDIR);
    if (path.includes('\0')) fail(E.INVAL);
    const full = posix.join(dir.path, path);
    const root = dir.root;
    if (root !== '/' && full !== root && !full.startsWith(root + '/')) fail(E.NOTCAPABLE);
    return { full, dir };
  }

  iovecs(ptr, len) {
    const v = this.view;
    const out = [];
    for (let i = 0; i < len; i++) out.push([v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
    return out;
  }

  writeFilestat(ptr, st) {
    const v = this.view;
    v.setBigUint64(ptr, BigInt(st.dev || 0), true);
    v.setBigUint64(ptr + 8, BigInt(st.ino || 0), true);
    v.setUint8(ptr + 16, statFt(st));
    for (let i = 17; i < 24; i++) v.setUint8(ptr + i, 0);
    v.setBigUint64(ptr + 24, BigInt(st.nlink || 1), true);
    v.setBigUint64(ptr + 32, BigInt(st.size || 0), true);
    v.setBigUint64(ptr + 40, ns(st.atimeMs || 0), true);
    v.setBigUint64(ptr + 48, ns(st.mtimeMs || 0), true);
    v.setBigUint64(ptr + 56, ns(st.ctimeMs || 0), true);
  }

  fstat(f) {
    if (f.kind === 'file' || f.kind === 'stdio') return fs.fstatSync(f.real);
    return fs.statSync(f.path);
  }

  readInto(f, iovs, position) {
    const real = f.real;
    let total = 0;
    for (const [buf, len] of iovs) {
      if (!len) continue;
      const tmp = new Uint8Array(len);
      const pos = position === null ? (f.kind === 'file' ? f.pos : null) : position + total;
      const n = fs.readSync(real, tmp, 0, len, pos);
      this.writeBytes(buf, n === len ? tmp : tmp.subarray(0, n));
      total += n;
      if (position === null && f.kind === 'file') f.pos += n;
      if (n < len) break;
    }
    return total;
  }

  writeFrom(f, iovs, position) {
    let total = 0;
    const u8 = this.u8;
    const chunks = iovs.filter(([, len]) => len > 0).map(([buf, len]) => u8.slice(buf, buf + len));
    if (!chunks.length) return 0;
    const data = chunks.length === 1 ? chunks[0] : concat(chunks);
    if (f.kind === 'file') {
      let pos = position ?? f.pos;
      if (position === null && f.flags & FDFLAGS.APPEND) pos = fs.fstatSync(f.real).size;
      total = fs.writeSync(f.real, data, 0, data.length, pos);
      if (position === null) f.pos = pos + total;
    } else {
      total = fs.writeSync(f.real, data, 0, data.length, position);
    }
    return total;
  }

  imports() {
    const self = this;
    const wrap = (fn) =>
      function (...a) {
        try {
          return fn.apply(self, a) ?? E.SUCCESS;
        } catch (e) {
          if (e === kExit) throw e;
          return errnoOf(e);
        }
      };
    const imp = {
      args_get(argv, buf) {
        let off = buf;
        const v = this.view;
        this.args.forEach((a, i) => {
          const bytes = new TextEncoder().encode(a + '\0');
          v.setUint32(argv + i * 4, off, true);
          this.writeBytes(off, bytes);
          off += bytes.length;
        });
      },
      args_sizes_get(countPtr, sizePtr) {
        const v = this.view;
        v.setUint32(countPtr, this.args.length, true);
        v.setUint32(sizePtr, this.args.reduce((n, a) => n + new TextEncoder().encode(a).length + 1, 0), true);
      },
      environ_get(environ, buf) {
        let off = buf;
        const v = this.view;
        this.env.forEach((a, i) => {
          const bytes = new TextEncoder().encode(a + '\0');
          v.setUint32(environ + i * 4, off, true);
          this.writeBytes(off, bytes);
          off += bytes.length;
        });
      },
      environ_sizes_get(countPtr, sizePtr) {
        const v = this.view;
        v.setUint32(countPtr, this.env.length, true);
        v.setUint32(sizePtr, this.env.reduce((n, a) => n + new TextEncoder().encode(a).length + 1, 0), true);
      },
      clock_res_get(id, ptr) {
        if (id > 3) fail(E.INVAL);
        this.view.setBigUint64(ptr, id === 0 ? 1000000n : 1000n, true);
      },
      clock_time_get(id, _precision, ptr) {
        let t;
        if (id === 0) t = ns(performance.timeOrigin + performance.now());
        else if (id === 1 || id === 2 || id === 3) t = ns(performance.now());
        else fail(E.INVAL);
        this.view.setBigUint64(ptr, t, true);
      },
      fd_advise(fd) {
        const f = this.fd(fd);
        if (f.kind === 'dir') fail(E.BADF);
      },
      fd_allocate(fd, offset, len) {
        const f = this.fd(fd);
        if (f.kind !== 'file') fail(E.BADF);
        const want = Number(offset) + Number(len);
        if (fs.fstatSync(f.real).size < want) fs.ftruncateSync(f.real, want);
      },
      fd_close(fd) {
        const f = this.fd(fd);
        if (f.kind === 'file') fs.closeSync(f.real);
        this.fds.delete(fd);
      },
      fd_datasync(fd) {
        this.fd(fd);
      },
      fd_sync(fd) {
        this.fd(fd);
      },
      fd_fdstat_get(fd, ptr) {
        const f = this.fd(fd);
        let ft;
        let rights = f.rights;
        if (f.kind === 'dir') ft = FT.DIRECTORY;
        else if (f.kind === 'file') ft = FT.REGULAR_FILE;
        else {
          let tty = false;
          try {
            sys('ttySize', { fd: f.real });
            tty = true;
          } catch {}
          ft = tty ? FT.CHARACTER_DEVICE : FT.UNKNOWN;
          // wasi-libc's isatty(): a character device without the seek (1 << 2) and tell (1 << 5) rights.
          if (tty) rights &= ~((1n << 2n) | (1n << 5n));
          if (!tty) {
            try {
              const st = fs.fstatSync(f.real);
              ft = st.isFile() ? FT.REGULAR_FILE : st.isCharacterDevice() ? FT.CHARACTER_DEVICE : FT.UNKNOWN;
            } catch {}
          }
        }
        const v = this.view;
        v.setUint8(ptr, ft);
        v.setUint8(ptr + 1, 0);
        v.setUint16(ptr + 2, f.flags, true);
        v.setUint32(ptr + 4, 0, true);
        v.setBigUint64(ptr + 8, rights, true);
        v.setBigUint64(ptr + 16, f.kind === 'dir' ? RIGHTS_ALL : 0n, true);
      },
      fd_fdstat_set_flags(fd, flags) {
        const f = this.fd(fd);
        f.flags = flags;
      },
      fd_fdstat_set_rights(fd, base) {
        const f = this.fd(fd);
        if ((base | f.rights) !== f.rights) fail(E.NOTCAPABLE);
        f.rights = base;
      },
      fd_filestat_get(fd, ptr) {
        this.writeFilestat(ptr, this.fstat(this.fd(fd)));
      },
      fd_filestat_set_size(fd, size) {
        const f = this.fd(fd);
        if (f.kind !== 'file') fail(E.BADF);
        fs.ftruncateSync(f.real, Number(size));
      },
      fd_filestat_set_times(fd, atim, mtim, flags) {
        const f = this.fd(fd);
        if (f.kind === 'stdio') return;
        setTimes(f.path, atim, mtim, flags);
      },
      fd_pread(fd, iovs, iovsLen, offset, nreadPtr) {
        const f = this.fd(fd);
        if (f.kind === 'dir') fail(E.ISDIR);
        if (!(f.rights & RIGHT_FD_READ)) fail(E.NOTCAPABLE);
        this.view.setUint32(nreadPtr, this.readInto(f, this.iovecs(iovs, iovsLen), Number(offset)), true);
      },
      fd_pwrite(fd, iovs, iovsLen, offset, nwrittenPtr) {
        const f = this.fd(fd);
        if (f.kind === 'dir') fail(E.ISDIR);
        if (!(f.rights & RIGHT_FD_WRITE)) fail(E.NOTCAPABLE);
        this.view.setUint32(nwrittenPtr, this.writeFrom(f, this.iovecs(iovs, iovsLen), Number(offset)), true);
      },
      fd_read(fd, iovs, iovsLen, nreadPtr) {
        const f = this.fd(fd);
        if (f.kind === 'dir') fail(E.ISDIR);
        if (!(f.rights & RIGHT_FD_READ)) fail(E.NOTCAPABLE);
        this.view.setUint32(nreadPtr, this.readInto(f, this.iovecs(iovs, iovsLen), null), true);
      },
      fd_write(fd, iovs, iovsLen, nwrittenPtr) {
        const f = this.fd(fd);
        if (f.kind === 'dir') fail(E.ISDIR);
        if (!(f.rights & RIGHT_FD_WRITE)) fail(E.NOTCAPABLE);
        this.view.setUint32(nwrittenPtr, this.writeFrom(f, this.iovecs(iovs, iovsLen), null), true);
      },
      fd_prestat_get(fd, ptr) {
        const f = this.fds.get(fd);
        if (!f) fail(E.BADF);
        if (!f.preopen) fail(E.BADF);
        const v = this.view;
        v.setUint8(ptr, 0);
        v.setUint32(ptr + 4, new TextEncoder().encode(f.preopen).length, true);
      },
      fd_prestat_dir_name(fd, ptr, len) {
        const f = this.fds.get(fd);
        if (!f || !f.preopen) fail(E.BADF);
        const bytes = new TextEncoder().encode(f.preopen);
        if (bytes.length > len) fail(E.NOBUFS);
        this.writeBytes(ptr, bytes);
      },
      fd_readdir(fd, buf, bufLen, cookie, bufusedPtr) {
        const f = this.fd(fd);
        if (f.kind !== 'dir') fail(E.NOTDIR);
        const entries = sys('readdir', { path: f.path, ino: true });
        const v = this.view;
        let off = 0;
        for (let i = Number(cookie); i < entries.length && off < bufLen; i++) {
          const [name, type, ino] = entries[i];
          const nameBytes = new TextEncoder().encode(name);
          const head = new DataView(new ArrayBuffer(24));
          head.setBigUint64(0, BigInt(i + 1), true);
          head.setBigUint64(8, BigInt(ino || 0), true);
          head.setUint32(16, nameBytes.length, true);
          head.setUint8(20, direntFt(type));
          const rec = new Uint8Array(24 + nameBytes.length);
          rec.set(new Uint8Array(head.buffer), 0);
          rec.set(nameBytes, 24);
          const n = Math.min(rec.length, bufLen - off);
          this.writeBytes(buf + off, rec.subarray(0, n));
          off += n;
        }
        v.setUint32(bufusedPtr, off, true);
      },
      fd_renumber(from, to) {
        const f = this.fd(from);
        const t = this.fd(to);
        if (t.kind === 'file') fs.closeSync(t.real);
        this.fds.set(to, f);
        this.fds.delete(from);
      },
      fd_seek(fd, offset, whence, newPtr) {
        const f = this.fd(fd);
        if (f.kind === 'stdio') fail(E.SPIPE);
        if (f.kind === 'dir') fail(E.BADF);
        const off = Number(offset);
        let pos;
        if (whence === 0) pos = off;
        else if (whence === 1) pos = f.pos + off;
        else if (whence === 2) pos = fs.fstatSync(f.real).size + off;
        else fail(E.INVAL);
        if (pos < 0) fail(E.INVAL);
        f.pos = pos;
        this.view.setBigUint64(newPtr, BigInt(pos), true);
      },
      fd_tell(fd, ptr) {
        const f = this.fd(fd);
        if (f.kind !== 'file') fail(E.SPIPE);
        this.view.setBigUint64(ptr, BigInt(f.pos), true);
      },
      path_create_directory(fd, ptr, len) {
        fs.mkdirSync(this.resolve(fd, this.str(ptr, len)).full);
      },
      path_filestat_get(fd, flags, ptr, len, out) {
        const { full } = this.resolve(fd, this.str(ptr, len));
        this.writeFilestat(out, flags & 1 ? fs.statSync(full) : fs.lstatSync(full));
      },
      path_filestat_set_times(fd, _flags, ptr, len, atim, mtim, fst) {
        setTimes(this.resolve(fd, this.str(ptr, len)).full, atim, mtim, fst);
      },
      path_link(oldFd, _oldFlags, oldPtr, oldLen, newFd, newPtr, newLen) {
        fs.linkSync(this.resolve(oldFd, this.str(oldPtr, oldLen)).full, this.resolve(newFd, this.str(newPtr, newLen)).full);
      },
      path_open(dirfd, dirflags, ptr, len, oflags, rightsBase, _rightsInh, fdflags, fdPtr) {
        const { full, dir } = this.resolve(dirfd, this.str(ptr, len));
        let st = null;
        try {
          st = dirflags & 1 ? fs.statSync(full) : fs.lstatSync(full);
        } catch (e) {
          if (e.code !== 'ENOENT' || !(oflags & OFLAGS.CREAT)) throw e;
        }
        if (st && oflags & OFLAGS.CREAT && oflags & OFLAGS.EXCL) fail(E.EXIST);
        if (st && st.isSymbolicLink() && !(dirflags & 1)) fail(E.LOOP);
        if (oflags & OFLAGS.DIRECTORY && st && !st.isDirectory()) fail(E.NOTDIR);
        if (st && st.isDirectory()) {
          if (oflags & OFLAGS.TRUNC) fail(E.ISDIR);
          const n = this.allocFd({ kind: 'dir', path: full, root: dir.root, rights: RIGHTS_ALL, flags: fdflags });
          this.view.setUint32(fdPtr, n, true);
          return;
        }
        if (oflags & OFLAGS.DIRECTORY) fail(E.NOENT);
        const rights = BigInt(rightsBase);
        const write = (rights & (RIGHT_FD_WRITE | (1n << 22n) | (1n << 8n))) !== 0n || oflags & OFLAGS.TRUNC;
        const read = (rights & RIGHT_FD_READ) !== 0n || !write;
        const c = fs.constants;
        let flags = read && write ? c.O_RDWR : write ? c.O_WRONLY : c.O_RDONLY;
        if (oflags & OFLAGS.CREAT) flags |= c.O_CREAT;
        if (oflags & OFLAGS.EXCL) flags |= c.O_EXCL;
        if (oflags & OFLAGS.TRUNC) flags |= c.O_TRUNC;
        const real = fs.openSync(full, flags);
        const n = this.allocFd({ kind: 'file', real, path: full, pos: 0, rights: rights & RIGHTS_ALL, flags: fdflags });
        this.view.setUint32(fdPtr, n, true);
      },
      path_readlink(fd, ptr, len, buf, bufLen, usedPtr) {
        const target = new TextEncoder().encode(fs.readlinkSync(this.resolve(fd, this.str(ptr, len)).full));
        const n = Math.min(target.length, bufLen);
        this.writeBytes(buf, target.subarray(0, n));
        this.view.setUint32(usedPtr, n, true);
      },
      path_remove_directory(fd, ptr, len) {
        const { full } = this.resolve(fd, this.str(ptr, len));
        if (!fs.lstatSync(full).isDirectory()) fail(E.NOTDIR);
        fs.rmdirSync(full);
      },
      path_rename(oldFd, oldPtr, oldLen, newFd, newPtr, newLen) {
        fs.renameSync(this.resolve(oldFd, this.str(oldPtr, oldLen)).full, this.resolve(newFd, this.str(newPtr, newLen)).full);
      },
      path_symlink(oldPtr, oldLen, fd, newPtr, newLen) {
        fs.symlinkSync(this.str(oldPtr, oldLen), this.resolve(fd, this.str(newPtr, newLen)).full);
      },
      path_unlink_file(fd, ptr, len) {
        const { full } = this.resolve(fd, this.str(ptr, len));
        if (fs.lstatSync(full).isDirectory()) fail(E.ISDIR);
        fs.unlinkSync(full);
      },
      poll_oneoff(inPtr, outPtr, nsubs, neventsPtr) {
        if (nsubs === 0) fail(E.INVAL);
        const v = this.view;
        const now = ns(performance.now());
        const events = [];
        let sleepUntil = null;
        for (let i = 0; i < nsubs; i++) {
          const p = inPtr + i * 48;
          const userdata = v.getBigUint64(p, true);
          const tag = v.getUint8(p + 8);
          if (tag === 0) {
            const clock = v.getUint32(p + 16, true);
            const timeout = v.getBigUint64(p + 24, true);
            const abs = v.getUint16(p + 40, true) & 1;
            let deadline = abs ? timeout : now + timeout;
            if (abs && clock === 0) deadline = now + (timeout - ns(performance.timeOrigin + performance.now()));
            if (sleepUntil === null || deadline < sleepUntil.deadline) sleepUntil = { deadline, userdata };
          } else {
            // fd_read / fd_write: report ready (reads may block, like a regular file)
            events.push({ userdata, error: 0, type: tag, nbytes: 1n });
          }
        }
        if (!events.length && sleepUntil) {
          const ms = Number(sleepUntil.deadline - ns(performance.now())) / 1e6;
          if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
          events.push({ userdata: sleepUntil.userdata, error: 0, type: 0, nbytes: 0n });
        }
        events.forEach((ev, i) => {
          const p = outPtr + i * 32;
          v.setBigUint64(p, ev.userdata, true);
          v.setUint16(p + 8, ev.error, true);
          v.setUint8(p + 10, ev.type);
          v.setBigUint64(p + 16, ev.nbytes, true);
          v.setUint16(p + 24, 0, true);
        });
        v.setUint32(neventsPtr, events.length, true);
      },
      proc_exit(code) {
        if (!this.returnOnExit) process.exit(code);
        this.owner[kExitCode] = code;
        throw kExit;
      },
      proc_raise() {
        return E.NOSYS;
      },
      sched_yield() {},
      random_get(buf, len) {
        // getRandomValues rejects views of shared memory: fill a private buffer and copy
        for (let off = 0; off < len; off += 65536) {
          const n = Math.min(65536, len - off);
          this.writeBytes(buf + off, crypto.getRandomValues(new Uint8Array(n)));
        }
      },
      sock_accept() {
        return E.NOTSUP;
      },
      sock_recv() {
        return E.NOTSUP;
      },
      sock_send() {
        return E.NOTSUP;
      },
      sock_shutdown() {
        return E.NOTSUP;
      },
    };
    const out = {};
    for (const [k, fn] of Object.entries(imp)) out[k] = wrap(fn);
    return out;
  }
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function absolute(p) {
  if (p.startsWith('/')) return p;
  const cwd = process.cwd();
  return (cwd === '/' ? '' : cwd) + '/' + p;
}

function setTimes(path, atim, mtim, flags) {
  if ((flags & FSTFLAGS.ATIM && flags & FSTFLAGS.ATIM_NOW) || (flags & FSTFLAGS.MTIM && flags & FSTFLAGS.MTIM_NOW)) fail(E.INVAL);
  const st = fs.statSync(path);
  const now = Date.now() / 1000;
  const a = flags & FSTFLAGS.ATIM_NOW ? now : flags & FSTFLAGS.ATIM ? Number(atim) / 1e9 : st.atimeMs / 1000;
  const m = flags & FSTFLAGS.MTIM_NOW ? now : flags & FSTFLAGS.MTIM ? Number(mtim) / 1e9 : st.mtimeMs / 1000;
  fs.utimesSync(path, a, m);
}

export default { WASI };
