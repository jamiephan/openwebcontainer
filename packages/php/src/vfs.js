// An Emscripten filesystem over the container's synchronous `fs`: PHP works on the real files, the
// same ones the editor, the shell and other processes see. PHP's own root stays in place for /dev and
// the private /preload and /owc directories; every other path goes to the container.
const fs = require('fs');

// Node error codes → Emscripten (WASI) errno.
const ERRNO = { EAGAIN: 6, EACCES: 2, EBADF: 8, EBUSY: 10, EEXIST: 20, EFBIG: 22, EINVAL: 28, EIO: 29, EISDIR: 31, ELOOP: 32, EMFILE: 33, ENAMETOOLONG: 37, ENOENT: 44, ENOSPC: 51, ENOSYS: 52, ENOTDIR: 54, ENOTEMPTY: 55, EPERM: 63, EPIPE: 64, EROFS: 69, EXDEV: 75 };

// Every syscall is a round trip to the kernel, and PHP stats each component of every path. Directory
// nodes are therefore trusted for a moment; `invalidate()` ends that when something else has run.
const DIRECTORY_TTL = 500;
let epoch = 0;
export const invalidate = () => void epoch++;

export function mountContainer(FS, cwd) {
  const wrap = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (e?.code && e.code in ERRNO) throw new FS.ErrnoError(ERRNO[e.code]);
      throw e;
    }
  };
  const pathOf = (node) => {
    const parts = [];
    for (; node.parent !== node; node = node.parent) parts.unshift(node.name);
    return `/${parts.join('/')}`;
  };
  const child = (parent, name) => `${pathOf(parent).replace(/\/$/, '')}/${name}`;
  const createNode = (parent, name, mode) => {
    const node = FS.createNode(parent, name, mode);
    node.node_ops = nodeOps;
    node.stream_ops = streamOps;
    return node;
  };
  const remember = (node, st) => {
    node.stat = st;
    node.at = Date.now();
    node.epoch = epoch;
    return node;
  };
  const current = (node) => node.epoch === epoch && Date.now() - node.at < DIRECTORY_TTL;
  const statOf = (st) => ({
    dev: st.dev ?? 1, ino: st.ino ?? 1, mode: st.mode, nlink: st.nlink ?? 1, uid: 0, gid: 0, rdev: 0, size: st.size,
    atime: st.atime, mtime: st.mtime, ctime: st.ctime, blksize: 4096, blocks: Math.ceil(st.size / 512),
  });

  const nodeOps = {
    getattr: (node) =>
      wrap(() => {
        // A file's attributes are only reused by the stat that directly follows its lookup.
        const { stat } = node;
        if (stat && current(node)) {
          if (!FS.isDir(stat.mode)) node.stat = null;
          return statOf(stat);
        }
        const st = fs.lstatSync(pathOf(node));
        if (FS.isDir(st.mode)) remember(node, st);
        return statOf(st);
      }),
    setattr: (node, attr) =>
      wrap(() => {
        const p = pathOf(node);
        if (attr.mode !== undefined) fs.chmodSync(p, attr.mode & 0o7777);
        if (attr.atime !== undefined || attr.mtime !== undefined) {
          const st = fs.lstatSync(p);
          fs.utimesSync(p, new Date(attr.atime ?? st.atime), new Date(attr.mtime ?? st.mtime));
        }
        if (attr.size !== undefined) fs.truncateSync(p, attr.size);
        node.stat = null;
      }),
    lookup: (parent, name) =>
      wrap(() => {
        const st = fs.lstatSync(child(parent, name));
        return remember(createNode(parent, name, st.mode), st);
      }),
    mknod: (parent, name, mode) =>
      wrap(() => {
        const p = child(parent, name);
        if (FS.isDir(mode)) fs.mkdirSync(p, { mode: mode & 0o777 });
        else fs.writeFileSync(p, '', { mode: mode & 0o777 });
        return createNode(parent, name, mode);
      }),
    rename: (node, dir, name) =>
      wrap(() => {
        fs.renameSync(pathOf(node), child(dir, name));
        node.name = name;
      }),
    unlink: (parent, name) => wrap(() => fs.unlinkSync(child(parent, name))),
    rmdir: (parent, name) => wrap(() => fs.rmdirSync(child(parent, name))),
    readdir: (node) => wrap(() => ['.', '..', ...fs.readdirSync(pathOf(node))]),
    symlink: (parent, name, target) => wrap(() => fs.symlinkSync(target, child(parent, name))),
    readlink: (node) => wrap(() => fs.readlinkSync(pathOf(node))),
  };

  const view = (buffer, offset, length) => new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
  const streamOps = {
    open: (stream) =>
      wrap(() => {
        if (!FS.isFile(stream.node.mode)) return;
        // Creation, truncation and appending have already been handled by Emscripten's FS.
        stream.nfd = fs.openSync(pathOf(stream.node), stream.flags & 3 ? 'r+' : 'r');
        stream.shared.refcount = 1;
      }),
    dup: (stream) => void (stream.nfd !== undefined && stream.shared.refcount++),
    close: (stream) => wrap(() => void (stream.nfd !== undefined && --stream.shared.refcount === 0 && fs.closeSync(stream.nfd))),
    read: (stream, buffer, offset, length, position) => wrap(() => fs.readSync(stream.nfd, view(buffer, offset, length), 0, length, position)),
    write: (stream, buffer, offset, length, position) =>
      wrap(() => {
        stream.node.stat = null;
        return fs.writeSync(stream.nfd, view(buffer, offset, length), 0, length, position);
      }),
    llseek: (stream, offset, whence) => {
      let position = offset;
      if (whence === 1) position += stream.position;
      else if (whence === 2) position += wrap(() => fs.fstatSync(stream.nfd)).size;
      if (position < 0) throw new FS.ErrnoError(ERRNO.EINVAL);
      return position;
    },
  };

  // The defaults Emscripten creates would hide the container's directories of the same name.
  FS.rmdir('/tmp');
  FS.rmdir('/home/web_user');
  FS.rmdir('/home');
  Object.assign(FS.root, { node_ops: nodeOps, stream_ops: streamOps });
  // Only directory nodes are cached; a file is looked up again each time.
  const add = FS.hashAddNode;
  FS.hashAddNode = (node) => void ((node.parent.node_ops !== nodeOps || FS.isDir(node.mode)) && add.call(FS, node));
  const lookupNode = FS.lookupNode;
  FS.lookupNode = (parent, name) => {
    const node = lookupNode.call(FS, parent, name);
    // An outdated directory may be gone by now, so it is looked up afresh. (Freshly looked up
    // nodes are current, and the private directories are never outdated.)
    if (node.epoch === undefined || current(node) || FS.isMountpoint(node)) return node;
    FS.hashRemoveNode(node);
    return lookupNode.call(FS, parent, name);
  };
  FS.chdir(cwd);
}
