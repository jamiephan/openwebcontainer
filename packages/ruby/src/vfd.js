// Descriptors Ruby opens under /dev/owc/: an RPC channel to this launcher, TCP sockets and
// listeners on the container's virtual network, and in-process pipes. To Ruby they are ordinary IO
// objects, so read, write, IO.select and the nonblocking calls work on them unchanged.
const ERRNO = { EAGAIN: 6, EBADF: 8, EINVAL: 28, EIO: 29, EPIPE: 64, ESPIPE: 70, ECONNRESET: 15, ENOTCONN: 53 };
const SOCKET_STREAM = 6;
const NONBLOCK = 4;
// fd_read | fd_fdstat_set_flags | fd_write | fd_filestat_get | poll_fd_readwrite | sock_shutdown
const RIGHTS = (1n << 1n) | (1n << 3n) | (1n << 6n) | (1n << 21n) | (1n << 27n) | (1n << 28n);
// Above anything node:wasi hands out for files (it counts up from 4).
const FIRST_FD = 700;
const PATH = /^\/?dev\/owc\/(rpc|sock|port|pipe)(?:\/(\d+))?(?:\/([rw]))?$/;

const concat = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
};

/** Wrap a WASI import object. `call(op, args, body)` serves the RPC and returns `[value, bytes]`. */
export function withVirtualFds(wasi, { net, memory, call }) {
  const fds = new Map();
  const pipes = new Map();
  let nextPipe = 1;
  const view = () => new DataView(memory().buffer);
  const bytes = (ptr, len) => new Uint8Array(memory().buffer, ptr, len);
  const iovecs = (ptr, n) => {
    const v = view();
    return Array.from({ length: n }, (_, i) => [v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
  };

  const open = (kind, id, end) => {
    const f = { kind, id, flags: 0 };
    if (kind === 'rpc') Object.assign(f, { input: [], output: null });
    if (kind === 'pipe') {
      f.pipe = pipes.get(id);
      f.end = end;
      if (end === 'w') f.pipe.writers++;
      else f.pipe.readers++;
    }
    let fd = FIRST_FD;
    while (fds.has(fd)) fd++;
    fds.set(fd, f);
    return fd;
  };

  const request = (f) => {
    const input = concat(f.input);
    f.input = [];
    const v = new DataView(input.buffer);
    const headLength = v.getUint32(0);
    const head = JSON.parse(new TextDecoder().decode(input.subarray(8, 8 + headLength)));
    let res;
    let bin = new Uint8Array(0);
    try {
      if (head.op === 'pipe') {
        pipes.set(nextPipe, { chunks: [], writers: 0, readers: 0 });
        res = { value: { id: nextPipe++ } };
      } else {
        const [value, data] = call(head.op, head, input.subarray(8 + headLength));
        res = { value };
        if (data) bin = data;
      }
    } catch (e) {
      res = { error: e.code || 'EIO', message: e.message };
    }
    const json = new TextEncoder().encode(JSON.stringify(res));
    const lengths = new Uint8Array(8);
    new DataView(lengths.buffer).setUint32(0, json.length);
    new DataView(lengths.buffer).setUint32(4, bin.length);
    return concat([lengths, json, bin]);
  };

  /** Up to `len` bytes, or null when a nonblocking read would block. */
  const read = (f, len) => {
    if (f.kind === 'rpc') {
      f.output ??= request(f);
      const data = f.output.subarray(0, len);
      f.output = f.output.length > len ? f.output.subarray(len) : null;
      return data;
    }
    if (f.kind === 'sock') return net.recv(f.id, len, f.flags & NONBLOCK ? 0 : undefined);
    if (f.kind === 'pipe') {
      const { chunks, writers } = f.pipe;
      // Nothing else runs while Ruby reads, so an empty pipe would never fill: report it.
      if (!chunks.length) return writers ? null : new Uint8Array(0);
      const data = chunks[0].subarray(0, len);
      if (data.length < chunks[0].length) chunks[0] = chunks[0].subarray(len);
      else chunks.shift();
      return data;
    }
    throw { code: 'EINVAL' };
  };

  const write = (f, data) => {
    if (f.kind === 'rpc') f.input.push(data);
    else if (f.kind === 'sock') net.send(f.id, data);
    else if (f.kind === 'pipe' && f.end === 'w') {
      if (!f.pipe.readers) throw { code: 'EPIPE' };
      f.pipe.chunks.push(data);
    } else throw { code: 'EINVAL' };
  };

  const close = (f) => {
    if (f.kind === 'sock') net.close(f.id);
    else if (f.kind === 'port') net.unlisten(f.id);
    else if (f.kind === 'pipe') f.pipe[f.end === 'w' ? 'writers' : 'readers']--;
  };

  const out = { ...wasi };
  const override = (name, fn) => {
    const real = wasi[name];
    out[name] = (fd, ...rest) => {
      const f = fds.get(fd);
      if (!f) return real(fd, ...rest);
      try {
        return fn(f, fd, ...rest) ?? 0;
      } catch (e) {
        return ERRNO[e.code] ?? ERRNO.EIO;
      }
    };
  };

  override('fd_read', (f, fd, iovs, n, nreadPtr) => {
    let total = 0;
    for (const [ptr, len] of iovecs(iovs, n)) {
      if (!len) continue;
      const data = read(f, len);
      if (!data) return ERRNO.EAGAIN;
      bytes(ptr, data.length).set(data);
      total = data.length;
      // One receive per call: a second one could block although bytes were already delivered.
      break;
    }
    view().setUint32(nreadPtr, total, true);
  });
  override('fd_write', (f, fd, iovs, n, nwrittenPtr) => {
    const data = concat(iovecs(iovs, n).map(([ptr, len]) => bytes(ptr, len).slice()));
    if (data.length) write(f, data);
    view().setUint32(nwrittenPtr, data.length, true);
  });
  override('fd_close', (f, fd) => {
    fds.delete(fd);
    close(f);
  });
  override('fd_fdstat_get', (f, fd, ptr) => {
    bytes(ptr, 24).fill(0);
    const v = view();
    v.setUint8(ptr, SOCKET_STREAM);
    v.setUint16(ptr + 2, f.flags, true);
    v.setBigUint64(ptr + 8, RIGHTS, true);
  });
  override('fd_fdstat_set_flags', (f, fd, flags) => {
    f.flags = flags;
  });
  override('fd_filestat_get', (f, fd, ptr) => {
    bytes(ptr, 64).fill(0);
    view().setUint8(ptr + 16, SOCKET_STREAM);
  });
  override('fd_seek', () => ERRNO.ESPIPE);
  override('fd_tell', () => ERRNO.ESPIPE);

  out.path_open = (dirfd, dirflags, ptr, len, ...rest) => {
    const m = PATH.exec(new TextDecoder().decode(bytes(ptr, len).slice()));
    if (!m) return wasi.path_open(dirfd, dirflags, ptr, len, ...rest);
    view().setUint32(rest.at(-1), open(m[1], Number(m[2] ?? 0), m[3]), true);
    return 0;
  };

  // IO.select and blocking reads of nonblocking descriptors.
  out.poll_oneoff = (inPtr, outPtr, nsubs, neventsPtr) => {
    const v = view();
    const subs = Array.from({ length: nsubs }, (_, i) => {
      const p = inPtr + i * 48;
      const tag = v.getUint8(p + 8);
      return { userdata: v.getBigUint64(p, true), tag, fd: tag ? v.getUint32(p + 16, true) : null, p };
    });
    if (!subs.some((s) => fds.has(s.fd))) return wasi.poll_oneoff(inPtr, outPtr, nsubs, neventsPtr);

    let timeout = -1;
    for (const s of subs) {
      if (s.tag) continue;
      let ms = Number(v.getBigUint64(s.p + 24, true)) / 1e6;
      // An absolute deadline on the realtime (0) or monotonic clock.
      if (v.getUint16(s.p + 40, true) & 1) ms -= v.getUint32(s.p + 16, true) === 0 ? Date.now() : performance.now();
      timeout = timeout < 0 ? Math.max(0, ms) : Math.min(timeout, Math.max(0, ms));
    }

    const ports = [];
    const socks = [];
    const ready = [];
    for (const s of subs) {
      if (!s.tag) continue;
      const f = fds.get(s.fd);
      if (s.tag === 1 && f?.kind === 'port') ports.push(f.id);
      else if (s.tag === 1 && f?.kind === 'sock') socks.push(f.id);
      else if (s.tag === 1 && f?.kind === 'pipe') {
        if (f.pipe.chunks.length || !f.pipe.writers) ready.push(s);
      } else ready.push(s);
    }
    if (ports.length || socks.length) {
      const r = net.poll({ ports, socks, timeout: ready.length ? 0 : timeout });
      for (const s of subs) {
        const f = s.tag === 1 && fds.get(s.fd);
        if (f && ((f.kind === 'port' && r.ports.includes(f.id)) || (f.kind === 'sock' && r.socks.includes(f.id)))) ready.push(s);
      }
    } else if (!ready.length && timeout > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
    }
    const events = ready.length ? ready : subs.filter((s) => !s.tag).slice(0, 1);
    events.forEach((s, i) => {
      const p = outPtr + i * 32;
      bytes(p, 32).fill(0);
      const e = view();
      e.setBigUint64(p, s.userdata, true);
      e.setUint8(p + 10, s.tag);
      e.setBigUint64(p + 16, s.tag ? 1n : 0n, true);
    });
    view().setUint32(neventsPtr, events.length, true);
    return 0;
  };

  return out;
}
