// Low-level host for the official SQLite WebAssembly build (sqlite3.wasm from @sqlite.org/sqlite-wasm).
//
// The official JS glue initialises asynchronously, but node:sqlite is synchronous
// (`new DatabaseSync()`). This module therefore skips the glue and instantiates sqlite3.wasm
// directly. It provides the 36 POSIX/WASI-style imports the build needs on top of a Node-style
// `fs` object (the container's synchronous fs inside OWC). That way SQLite's own unix VFS reads
// and writes real files in the virtual filesystem, with no custom VFS involved.
//
// File locks (fcntl F_SETLK) always succeed: safe for one process per database file, which is
// what is supported.

const ERRNO = {
  EACCES: 2, EBADF: 8, EBUSY: 10, EEXIST: 20, EINVAL: 28, EIO: 29, EISDIR: 31, ELOOP: 32, EMFILE: 33,
  ENAMETOOLONG: 37, ENODEV: 43, ENOENT: 44, ENOSPC: 51, ENOSYS: 52, ENOTDIR: 54, ENOTEMPTY: 55,
  ENOTTY: 59, ENXIO: 60, EPERM: 63, EROFS: 69, ESPIPE: 70,
};
const errnoOf = (e) => ERRNO[e?.code] ?? ERRNO.EIO;

const AT_FDCWD = -100;
const O_ACCMODE = 3;
const O_CREAT = 64;
const O_EXCL = 128;
const O_TRUNC = 512;
const O_APPEND = 1024;
const O_DIRECTORY = 65536;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * @param {WebAssembly.Module} module compiled sqlite3.wasm
 * @param {object} fs Node-style sync fs (openSync, readSync, writeSync, fstatSync, statSync, ...)
 * @param {{ cwd: () => string }} opts
 */
export function instantiateSqlite(module, fs, { cwd = () => '/' } = {}) {
  const memory = new WebAssembly.Memory({ initial: 8388608 / 65536, maximum: 32768 });
  let buf = null;
  let U8, I32, U32, I64, F64;
  const views = () => {
    if (buf !== memory.buffer) {
      buf = memory.buffer;
      U8 = new Uint8Array(buf);
      I32 = new Int32Array(buf);
      U32 = new Uint32Array(buf);
      I64 = new BigInt64Array(buf);
      F64 = new Float64Array(buf);
    }
  };
  views();

  const cstr = (ptr) => {
    views();
    let end = ptr;
    while (U8[end]) end++;
    return dec.decode(U8.subarray(ptr, end));
  };
  const writeCStr = (s, ptr, max) => {
    views();
    const b = enc.encode(s);
    const n = Math.min(b.length, max - 1);
    U8.set(b.subarray(0, n), ptr);
    U8[ptr + n] = 0;
    return n;
  };

  // ---------------------------------------------------------------- file descriptors
  // wasm fd -> { kfd (fs fd, or null for directories), path, pos, flags }
  const fds = new Map();
  let nextFd = 3;
  const getFd = (fd) => {
    const f = fds.get(fd);
    if (!f) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
    return f;
  };
  const resolvePath = (dirfd, path, allowEmpty = false) => {
    if (path.startsWith('/')) return path;
    let base;
    if (dirfd === AT_FDCWD) base = cwd();
    else base = getFd(dirfd).path;
    if (!path) {
      if (allowEmpty) return base;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return (base === '/' ? '' : base) + '/' + path;
  };
  const writeStat = (ptr, s) => {
    views();
    U32[ptr >> 2] = s.dev >>> 0;
    U32[(ptr + 4) >> 2] = s.mode >>> 0;
    U32[(ptr + 8) >> 2] = s.nlink >>> 0;
    U32[(ptr + 12) >> 2] = s.uid >>> 0;
    U32[(ptr + 16) >> 2] = s.gid >>> 0;
    U32[(ptr + 20) >> 2] = s.rdev >>> 0;
    I64[(ptr + 24) >> 3] = BigInt(s.size);
    I32[(ptr + 32) >> 2] = 4096;
    I32[(ptr + 36) >> 2] = s.blocks ?? Math.ceil(s.size / 512);
    const t = (off, ms) => {
      I64[(ptr + off) >> 3] = BigInt(Math.floor(ms / 1000));
      U32[(ptr + off + 8) >> 2] = Math.floor((ms % 1000) * 1e6);
    };
    t(40, s.atimeMs);
    t(56, s.mtimeMs);
    t(72, s.ctimeMs);
    I64[(ptr + 88) >> 3] = BigInt(s.ino ?? 0);
    return 0;
  };
  const sysc = (fn) => {
    try {
      return fn();
    } catch (e) {
      return -errnoOf(e);
    }
  };
  const wasi = (fn) => {
    try {
      return fn();
    } catch (e) {
      return errnoOf(e);
    }
  };
  const fileSize = (f) => (f.kfd === null ? 0 : fs.fstatSync(f.kfd).size);
  const iovs = (iov, cnt) => {
    views();
    const out = [];
    for (let i = 0; i < cnt; i++) out.push([U32[(iov + i * 8) >> 2], U32[(iov + i * 8 + 4) >> 2]]);
    return out;
  };
  const isDir = (path) => {
    try {
      return (fs.statSync(path).mode & S_IFMT) === S_IFDIR;
    } catch {
      return false;
    }
  };

  let exports;
  const env = {
    memory,
    __syscall_openat(dirfd, pathPtr, flags, varargs) {
      return sysc(() => {
        const path = resolvePath(dirfd, cstr(pathPtr));
        const mode = varargs ? (views(), I32[varargs >> 2]) : 0o644;
        let kfd = null;
        if (flags & O_DIRECTORY || ((flags & O_ACCMODE) === 0 && !(flags & O_CREAT) && isDir(path))) {
          if (!isDir(path)) throw Object.assign(new Error('ENOTDIR'), { code: fs.existsSync(path) ? 'ENOTDIR' : 'ENOENT' });
        } else {
          kfd = fs.openSync(path, flags & (O_ACCMODE | O_CREAT | O_EXCL | O_TRUNC | O_APPEND), mode);
        }
        const fd = nextFd++;
        fds.set(fd, { kfd, path, pos: 0, flags });
        return fd;
      });
    },
    __syscall_fcntl64(fd, cmd, varargs) {
      return sysc(() => {
        const f = getFd(fd);
        switch (cmd) {
          case 0: {
            // F_DUPFD
            const nfd = nextFd++;
            fds.set(nfd, { ...f });
            return nfd;
          }
          case 1:
          case 2:
            return 0; // F_GETFD / F_SETFD
          case 3:
            return f.flags; // F_GETFL
          case 4:
            return 0; // F_SETFL
          case 12: // F_GETLK: report "unlocked"
            views();
            if (varargs) {
              const arg = U32[varargs >> 2];
              U8[arg] = 2;
              U8[arg + 1] = 0;
            }
            return 0;
          case 13:
          case 14:
            return 0; // F_SETLK / F_SETLKW: single-process locking always succeeds
          default:
            return -ERRNO.EINVAL;
        }
      });
    },
    __syscall_ioctl: () => -ERRNO.ENOTTY,
    __syscall_fstat64(fd, ptr) {
      return sysc(() => {
        const f = getFd(fd);
        return writeStat(ptr, f.kfd === null ? fs.statSync(f.path) : fs.fstatSync(f.kfd));
      });
    },
    __syscall_stat64: (pathPtr, ptr) => sysc(() => writeStat(ptr, fs.statSync(resolvePath(AT_FDCWD, cstr(pathPtr))))),
    __syscall_lstat64: (pathPtr, ptr) => sysc(() => writeStat(ptr, fs.lstatSync(resolvePath(AT_FDCWD, cstr(pathPtr))))),
    __syscall_newfstatat(dirfd, pathPtr, ptr, flags) {
      return sysc(() => {
        const path = resolvePath(dirfd, cstr(pathPtr), !!(flags & 4096));
        return writeStat(ptr, flags & 256 ? fs.lstatSync(path) : fs.statSync(path));
      });
    },
    __syscall_ftruncate64: (fd, length) => sysc(() => (fs.ftruncateSync(getFd(fd).kfd, Number(length)), 0)),
    __syscall_faccessat: (dirfd, pathPtr) => sysc(() => (fs.statSync(resolvePath(dirfd, cstr(pathPtr))), 0)),
    __syscall_fchmod: () => 0,
    __syscall_chmod: () => 0,
    __syscall_fchown32: () => 0,
    __syscall_utimensat: () => 0,
    __syscall_getcwd(ptr, size) {
      const c = cwd();
      if (enc.encode(c).length + 1 > size) return -68; // ERANGE
      writeCStr(c, ptr, size);
      return enc.encode(c).length + 1;
    },
    __syscall_mkdirat: (dirfd, pathPtr, mode) => sysc(() => (fs.mkdirSync(resolvePath(dirfd, cstr(pathPtr)), { mode }), 0)),
    __syscall_readlinkat(dirfd, pathPtr, ptr, size) {
      return sysc(() => {
        if (size <= 0) return -ERRNO.EINVAL;
        const target = enc.encode(String(fs.readlinkSync(resolvePath(dirfd, cstr(pathPtr)))));
        const n = Math.min(size, target.length);
        views();
        U8.set(target.subarray(0, n), ptr);
        return n;
      });
    },
    __syscall_rmdir: (pathPtr) => sysc(() => (fs.rmdirSync(resolvePath(AT_FDCWD, cstr(pathPtr))), 0)),
    __syscall_unlinkat(dirfd, pathPtr, flags) {
      return sysc(() => {
        const path = resolvePath(dirfd, cstr(pathPtr));
        if (flags === 512) fs.rmdirSync(path);
        else if (!flags) fs.unlinkSync(path);
        else return -ERRNO.EINVAL;
        return 0;
      });
    },
    emscripten_date_now: () => Date.now(),
    emscripten_get_now: () => globalThis.performance.now(),
    emscripten_get_heap_max: () => 2147483648,
    emscripten_resize_heap(requested) {
      const pages = Math.ceil((requested - memory.buffer.byteLength) / 65536);
      try {
        memory.grow(pages);
        views();
        return 1;
      } catch {
        return 0;
      }
    },
    _tzset_js(timezone, daylight, stdName, dstName) {
      views();
      const year = new Date().getFullYear();
      const winter = new Date(year, 0, 1).getTimezoneOffset();
      const summer = new Date(year, 6, 1).getTimezoneOffset();
      U32[timezone >> 2] = Math.max(winter, summer) * 60;
      I32[daylight >> 2] = Number(winter !== summer);
      const zone = (o) => `UTC${o >= 0 ? '-' : '+'}${String(Math.floor(Math.abs(o) / 60)).padStart(2, '0')}${String(Math.abs(o) % 60).padStart(2, '0')}`;
      const [std, dst] = summer < winter ? [zone(winter), zone(summer)] : [zone(summer), zone(winter)];
      writeCStr(std, stdName, 17);
      writeCStr(dst, dstName, 17);
    },
    _localtime_js(time, tm) {
      views();
      const d = new Date(Number(time) * 1000);
      I32[tm >> 2] = d.getSeconds();
      I32[(tm + 4) >> 2] = d.getMinutes();
      I32[(tm + 8) >> 2] = d.getHours();
      I32[(tm + 12) >> 2] = d.getDate();
      I32[(tm + 16) >> 2] = d.getMonth();
      I32[(tm + 20) >> 2] = d.getFullYear() - 1900;
      I32[(tm + 24) >> 2] = d.getDay();
      const start = new Date(d.getFullYear(), 0, 1);
      I32[(tm + 28) >> 2] = Math.floor((d - start) / 864e5);
      I32[(tm + 36) >> 2] = -(d.getTimezoneOffset() * 60);
      const summer = new Date(d.getFullYear(), 6, 1).getTimezoneOffset();
      const winter = start.getTimezoneOffset();
      I32[(tm + 32) >> 2] = Number(summer !== winter && d.getTimezoneOffset() === Math.min(winter, summer));
    },
    // mmap of a file region (SQLite maps the WAL index this way): a private copy in the heap,
    // written back on munmap when the mapping is shared and writable.
    _mmap_js(len, prot, flags, fd, offset, allocatedPtr, addrPtr) {
      return sysc(() => {
        const f = getFd(fd);
        const ptr = exports.emscripten_builtin_memalign(65536, len);
        if (!ptr) return -48; // ENOMEM
        views();
        U8.fill(0, ptr, ptr + len);
        if (f.kfd !== null) {
          const tmp = new Uint8Array(len);
          const n = fs.readSync(f.kfd, tmp, 0, len, Number(offset));
          views();
          U8.set(tmp.subarray(0, n), ptr);
        }
        I32[allocatedPtr >> 2] = 1;
        U32[addrPtr >> 2] = ptr;
        return 0;
      });
    },
    _munmap_js(addr, len, prot, flags, fd, offset) {
      return sysc(() => {
        const f = getFd(fd);
        if (prot & 2 && !(flags & 2) && f.kfd !== null) {
          views();
          fs.writeSync(f.kfd, U8.slice(addr, addr + len), 0, len, Number(offset));
        }
        return 0;
      });
    },
  };

  const wasiImports = {
    fd_close(fd) {
      return wasi(() => {
        const f = getFd(fd);
        fds.delete(fd);
        if (f.kfd !== null && ![...fds.values()].some((o) => o.kfd === f.kfd)) fs.closeSync(f.kfd);
        return 0;
      });
    },
    fd_read(fd, iov, cnt, pnum) {
      return wasi(() => {
        const f = getFd(fd);
        let total = 0;
        for (const [ptr, len] of iovs(iov, cnt)) {
          if (!len) continue;
          const tmp = new Uint8Array(len);
          const n = fs.readSync(f.kfd, tmp, 0, len, f.pos);
          views();
          U8.set(tmp.subarray(0, n), ptr);
          f.pos += n;
          total += n;
          if (n < len) break;
        }
        views();
        U32[pnum >> 2] = total;
        return 0;
      });
    },
    fd_write(fd, iov, cnt, pnum) {
      return wasi(() => {
        let total = 0;
        const f = fd <= 2 ? null : getFd(fd);
        for (const [ptr, len] of iovs(iov, cnt)) {
          if (!len) continue;
          views();
          const data = U8.slice(ptr, ptr + len);
          if (!f) fs.writeSync(fd, data);
          else {
            if (f.flags & O_APPEND) f.pos = fileSize(f);
            fs.writeSync(f.kfd, data, 0, len, f.pos);
            f.pos += len;
          }
          total += len;
        }
        views();
        U32[pnum >> 2] = total;
        return 0;
      });
    },
    fd_seek(fd, offset, whence, newOffset) {
      return wasi(() => {
        const f = getFd(fd);
        const off = Number(offset);
        const pos = whence === 0 ? off : whence === 1 ? f.pos + off : fileSize(f) + off;
        if (pos < 0) return ERRNO.EINVAL;
        f.pos = pos;
        views();
        I64[newOffset >> 3] = BigInt(pos);
        return 0;
      });
    },
    fd_sync: (fd) => wasi(() => (getFd(fd), 0)),
    fd_fdstat_get(fd, ptr) {
      return wasi(() => {
        const type = fd <= 2 ? 2 : getFd(fd).kfd === null ? 3 : 4;
        views();
        U8[ptr] = type;
        U8.fill(0, ptr + 1, ptr + 24);
        return 0;
      });
    },
    environ_sizes_get(pcount, psize) {
      views();
      U32[pcount >> 2] = 0;
      U32[psize >> 2] = 0;
      return 0;
    },
    environ_get: () => 0,
    clock_time_get(id, precision, ptime) {
      const now = id === 0 ? Date.now() : globalThis.performance.now();
      views();
      I64[ptime >> 3] = BigInt(Math.round(now * 1e6));
      return 0;
    },
  };

  const instance = new WebAssembly.Instance(module, { env, wasi_snapshot_preview1: wasiImports });
  exports = instance.exports;
  exports.__wasm_call_ctors();
  const rc = exports.sqlite3_initialize();
  if (rc !== 0) throw new Error(`sqlite3_initialize() failed (${rc})`);

  // ---------------------------------------------------------------- helpers for the API layer
  const table = exports.__indirect_function_table;
  const typeCode = { i: 0x7f, j: 0x7e, d: 0x7c, p: 0x7f };
  /** Make `fn` callable from C. `sig` is like 'vppp': result type (v = void), then params. */
  function addFunction(fn, sig) {
    const [ret, ...params] = sig;
    const type = [0x60, params.length, ...params.map((c) => typeCode[c]), ...(ret === 'v' ? [0] : [1, typeCode[ret]])];
    const section = (id, body) => [id, body.length, ...body];
    const bytes = new Uint8Array([
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      ...section(1, [1, ...type]),
      ...section(2, [1, 1, 0x65, 1, 0x66, 0, 0]),
      ...section(7, [1, 1, 0x66, 0, 0]),
    ]);
    const wrapped = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { f: fn } }).exports.f;
    const idx = table.grow(1);
    table.set(idx, wrapped);
    return idx;
  }

  const malloc = (n) => {
    const p = exports.malloc(n);
    if (!p && n) throw new RangeError('SQLite: out of memory');
    return p;
  };
  /** NUL-terminated UTF-8 copy of `s` (free with `free`); returns [ptr, byteLength]. */
  const allocString = (s) => {
    const b = enc.encode(s);
    const p = malloc(b.length + 1);
    views();
    U8.set(b, p);
    U8[p + b.length] = 0;
    return [p, b.length];
  };
  const allocBytes = (u8, alloc = malloc) => {
    const p = alloc(Math.max(u8.length, 1));
    views();
    U8.set(u8, p);
    return p;
  };
  const bytesAt = (ptr, n) => {
    views();
    return U8.slice(ptr, ptr + n);
  };
  const textAt = (ptr, n) => {
    views();
    return dec.decode(U8.subarray(ptr, ptr + n));
  };
  const scratch = malloc(64);
  const i32At = (p) => (views(), I32[p >> 2]);
  const ptrAt = (p) => (views(), U32[p >> 2]);
  const i64At = (p) => (views(), I64[p >> 3]);
  const f64At = (p) => (views(), F64[p >> 3]);

  return { exports, memory, cstr, malloc, free: exports.free, allocString, allocBytes, bytesAt, textAt, addFunction, scratch, i32At, ptrAt, i64At, f64At };
}
