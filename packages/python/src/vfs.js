// The container's filesystem as Python's root filesystem: an Emscripten file system backend (like
// Emscripten's NODEFS) over the synchronous `fs`. Only /dev, /proc and the files in `extra` (the
// standard library, kept in memory) are Python's own.
import fs from 'node:fs';

/** How long a cached directory is trusted before checking that no other process replaced it. */
const DIR_TTL = 200;
const now = () => Date.now();
/** Directories that were checked before this moment are checked again. */
let trusted = 0;

/** Something else may have changed files: a child process finished. */
export const invalidate = () => void (trusted = now() + 1);

/** The contents of a file without a name. */
class MemoryFile {
  constructor(data, st) {
    this.data = new Uint8Array(data);
    this.size = data.length;
    this.st = st;
  }
  _reserve(size) {
    if (size <= this.data.length) return;
    const data = new Uint8Array(Math.max(size, this.data.length * 2));
    data.set(this.data.subarray(0, this.size));
    this.data = data;
  }
  read(target, position) {
    const part = this.data.subarray(position, Math.min(this.size, position + target.length));
    target.set(part);
    return part.length;
  }
  write(bytes, position) {
    this._reserve(position + bytes.length);
    this.data.set(bytes, position);
    this.size = Math.max(this.size, position + bytes.length);
    return bytes.length;
  }
  truncate(size) {
    if (size === undefined) return;
    this._reserve(size);
    if (size < this.size) this.data.fill(0, size, this.size);
    this.size = size;
  }
}

/**
 * @param em Emscripten internals (see the hook added by build.mjs)
 * @param extra absolute path → `{ size, load() }`: read-only files that only Python sees
 */
export function installVfs(em, extra) {
  const { FS, MEMFS, ERRNO_CODES, mmapAlloc } = em;
  const fail = (code) => new FS.ErrnoError(ERRNO_CODES[code] ?? ERRNO_CODES.EIO);
  const attempt = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (!e.code) throw e;
      throw fail(e.code);
    }
  };
  const own = new Set(['/dev', '/proc']);
  // Pyodide has "/" compiled in as Python's prefix, so it starts with /lib. The prefix becomes
  // /usr/local right after that (_owc.py).
  const isLib = (path) => path === '/lib' && !fs.existsSync('/lib');

  const pathOf = (node) => {
    const parts = [];
    for (; node.parent !== node; node = node.parent) parts.push(node.name);
    return `/${parts.reverse().join('/')}`;
  };
  const child = (parent, name) => {
    const dir = pathOf(parent);
    return dir === '/' ? `/${name}` : `${dir}/${name}`;
  };

  /**
   * Other processes change files at any time, so only directories stay in Emscripten's node cache,
   * and those are checked again after DIR_TTL.
   */
  const node = (parent, name, st) => {
    const isDir = FS.isDir(st.mode);
    const n = isDir ? FS.createNode(parent, name, st.mode, 0) : new FS.FSNode(parent, name, st.mode, 0);
    n.node_ops = nodeOps;
    n.stream_ops = streamOps;
    n.uncached = !isDir;
    n.checked = now();
    n.st = st; // answers the getattr() that usually follows a lookup
    return n;
  };
  const virtual = (parent, name, path) => {
    const n = FS.createNode(parent, name, extra[path] ? 0o100444 : 0o40755, 0);
    n.node_ops = extra[path] ? { getattr: (x) => attrs(x, fixed(x)) } : nodeOps;
    n.stream_ops = extraOps;
    n.extra = extra[path];
    n.virtual = true;
    return n;
  };
  const link = (parent, name, target) => {
    const n = new FS.FSNode(parent, name, 0o120777, 0);
    n.node_ops = { getattr: (x) => attrs(x, fixed(x)), readlink: () => target };
    n.uncached = true;
    return n;
  };
  const fixed = (n) => {
    const t = new Date(0);
    return { dev: 2, ino: n.id, mode: n.mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size: n.extra?.size ?? 0, blocks: 0, atime: t, mtime: t, ctime: t };
  };
  const attrs = (n, s) => ({
    dev: s.dev, ino: s.ino, mode: s.mode, nlink: s.nlink, uid: s.uid, gid: s.gid, rdev: s.rdev, size: s.size,
    atime: s.atime, mtime: s.mtime, ctime: s.ctime, blksize: 4096, blocks: s.blocks,
  });

  const setattr = (n, attr, target) =>
    attempt(() => {
      if (attr.mode !== undefined && attr.mode !== null) {
        fs.chmodSync(pathOf(n), attr.mode & 0o7777);
        n.mode = attr.mode;
      }
      if (typeof (attr.atime ?? attr.mtime) === 'number') {
        const s = fs.lstatSync(pathOf(n));
        fs.utimesSync(pathOf(n), new Date(attr.atime ?? s.atime), new Date(attr.mtime ?? s.mtime));
      }
      if (attr.size !== undefined) {
        if (typeof target === 'number') fs.ftruncateSync(target, attr.size);
        else fs.truncateSync(target, attr.size);
      }
      n.st = null;
    });

  /**
   * The kernel drops a file's contents with its last name, even while it is open. Programs rely on
   * keeping them (tempfile.TemporaryFile): streams of this process get a copy in memory.
   */
  const keepOpen = (path) => {
    const open = FS.streams.filter((s) => s?.nfd !== undefined && !s.shared.memory);
    if (!open.length) return;
    const st = fs.lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink > 1) return;
    for (const s of open) {
      if (s.shared.memory || fs.fstatSync(s.nfd).ino !== st.ino) continue;
      const memory = (st.memory ??= new MemoryFile(fs.readFileSync(path), st));
      s.shared.memory = memory;
    }
  };

  const nodeOps = {
    getattr(n) {
      if (n.virtual) return attrs(n, fixed(n));
      const s = n.st ?? attempt(() => fs.lstatSync(pathOf(n)));
      n.st = null;
      return attrs(n, s);
    },
    setattr: (n, attr) => setattr(n, attr, pathOf(n)),
    lookup(parent, name) {
      const path = child(parent, name);
      if (own.has(path) || extra[path]) return virtual(parent, name, path);
      if (isLib(path)) return link(parent, name, '/usr/local/lib');
      return node(parent, name, attempt(() => fs.lstatSync(path)));
    },
    mknod(parent, name, mode) {
      const path = child(parent, name);
      if (!FS.isDir(mode) && !FS.isFile(mode)) throw fail('EPERM');
      attempt(() => {
        if (FS.isDir(mode)) fs.mkdirSync(path);
        else fs.writeFileSync(path, '', { flag: 'wx' });
        // Python's umask: the kernel creates files as 644 and directories as 755
        const want = mode & 0o777;
        if (want !== (FS.isDir(mode) ? 0o755 : 0o644)) fs.chmodSync(path, want);
      });
      return node(parent, name, attempt(() => fs.lstatSync(path)));
    },
    rename(old, dir, name) {
      const [from, to] = [pathOf(old), child(dir, name)];
      attempt(() => {
        if (from !== to) keepOpen(to);
        fs.renameSync(from, to);
      });
      // Nodes below the renamed directory (or the one it replaced) have the old path cached.
      forget((n) => n === old || within(n, old) || (n.parent === dir && n.name === name));
      old.name = name;
    },
    unlink(parent, name) {
      const path = child(parent, name);
      attempt(() => {
        keepOpen(path);
        fs.unlinkSync(path);
      });
    },
    rmdir: (parent, name) => attempt(() => fs.rmdirSync(child(parent, name))),
    readdir(n) {
      const names = attempt(() => fs.readdirSync(pathOf(n)));
      if (n === FS.root) for (const p of own) if (!names.includes(p.slice(1))) names.push(p.slice(1));
      return ['.', '..', ...names];
    },
    symlink: (parent, name, target) => attempt(() => fs.symlinkSync(target, child(parent, name))),
    readlink: (n) => attempt(() => fs.readlinkSync(pathOf(n))),
  };

  const within = (n, dir) => {
    for (; n.parent !== n; n = n.parent) if (n.parent === dir) return true;
    return false;
  };
  const forget = (match) => {
    const gone = [];
    for (let i = 0; i < FS.nameTable.length; i++) for (let n = FS.nameTable[i]; n; n = n.name_next) if (n.checked && match(n)) gone.push(n);
    for (const n of gone) FS.hashRemoveNode(n);
  };

  const llseek = (stream, offset, whence, size) => {
    const position = offset + (whence === 1 ? stream.position : whence === 2 ? size() : 0);
    if (position < 0) throw fail('EINVAL');
    return position;
  };
  const mmap = (read) => (stream, length, position) => {
    if (!FS.isFile(stream.node.mode)) throw fail('ENODEV');
    const ptr = mmapAlloc(length);
    if (!ptr) throw fail('ENOMEM');
    read(stream, em.HEAPU8, ptr, length, position);
    return { ptr, allocated: true };
  };

  const streamOps = {
    open(stream) {
      stream.node.st = null;
      if (FS.isDir(stream.node.mode)) return;
      // Creation, truncation and O_EXCL were handled by FS.open.
      const flags = stream.flags & (3 | 1024);
      stream.shared.refs = 1;
      stream.nfd = attempt(() => fs.openSync(pathOf(stream.node), flags));
    },
    close(stream) {
      if (stream.nfd !== undefined && --stream.shared.refs === 0) attempt(() => fs.closeSync(stream.nfd));
    },
    dup: (stream) => void stream.shared.refs++,
    getattr(stream) {
      if (stream.nfd === undefined) return nodeOps.getattr(stream.node);
      const { memory } = stream.shared;
      if (memory) return attrs(stream.node, { ...memory.st, nlink: 0, size: memory.size });
      return attrs(stream.node, attempt(() => fs.fstatSync(stream.nfd)));
    },
    setattr(stream, attr) {
      if (stream.shared.memory) stream.shared.memory.truncate(attr.size);
      else setattr(stream.node, attr, stream.nfd ?? pathOf(stream.node));
    },
    read: (stream, buffer, offset, length, position) =>
      stream.shared.memory?.read(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length), position) ??
      attempt(() => fs.readSync(stream.nfd, new Uint8Array(buffer.buffer), buffer.byteOffset + offset, length, position)),
    write: (stream, buffer, offset, length, position) =>
      stream.shared.memory?.write(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length), position) ??
      attempt(() => fs.writeSync(stream.nfd, new Uint8Array(buffer.buffer), buffer.byteOffset + offset, length, position)),
    llseek: (stream, offset, whence) => llseek(stream, offset, whence, () => stream.shared.memory?.size ?? attempt(() => fs.fstatSync(stream.nfd)).size),
    mmap: null,
    msync(stream, buffer, offset, length) {
      streamOps.write(stream, buffer, 0, length, offset);
      return 0;
    },
  };
  streamOps.mmap = mmap(streamOps.read);

  const extraOps = {
    read(stream, buffer, offset, length, position) {
      const data = (stream.node.data ??= stream.node.extra.load());
      const part = data.subarray(position, position + length);
      new Uint8Array(buffer.buffer).set(part, buffer.byteOffset + offset);
      return part.length;
    },
    llseek: (stream, offset, whence) => llseek(stream, offset, whence, () => stream.node.extra.size),
  };

  // ------------------------------------------------------------------ hooks into Emscripten's FS
  const lookupNode = FS.lookupNode;
  FS.lookupNode = (parent, name) => {
    const n = lookupNode(parent, name);
    if (n.checked && !n.uncached && (n.checked < trusted || now() - n.checked > DIR_TTL)) {
      let st = null;
      try {
        st = fs.lstatSync(pathOf(n));
      } catch {}
      if (!st || (st.mode & 0o170000) !== (n.mode & 0o170000)) {
        forget((x) => x === n || within(x, n));
        return lookupNode(parent, name);
      }
      n.mode = st.mode;
      n.st = st;
      n.checked = now();
    }
    return n;
  };
  const hashAddNode = FS.hashAddNode;
  FS.hashAddNode = (n) => (n.uncached ? undefined : hashAddNode(n));

  // The container has no users to separate, so file modes are informational, as for its other
  // processes (Emscripten would also have to know the process' umask and ids).
  FS.nodePermissions = () => 0;

  FS.staticInit = () => {
    FS.nameTable = new Array(4096);
    FS.mount({ mount: () => Object.assign(node(null, '/', fs.lstatSync('/')), { checked: 0 }) }, {}, '/');
    for (const p of own) FS.mount(MEMFS, {}, p);
    const mkdir = FS.mkdir;
    FS.mkdir = (p, mode) => (own.has(p) ? FS.lookupPath(p).node : mkdir(p, mode));
    FS.createDefaultDevices();
    FS.createSpecialDirectories();
    FS.mkdir = mkdir;
    FS.filesystems = { MEMFS };
  };
}
