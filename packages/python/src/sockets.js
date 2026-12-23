// Python's sockets, pipes and poll()/select(). CPython's C modules are unchanged; the system calls
// below them are implemented here on the container's network (`net` of owc:host), which blocks the
// process like real system calls do.
import { net, sleep } from 'owc:host';
import { RemoteHttp, concat } from './http.js';

const [AF_INET, AF_INET6] = [2, 10];
const [SOCK_STREAM, SOCK_DGRAM] = [1, 2];
const [POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL] = [1, 4, 8, 16, 32];
const O_NONBLOCK = 2048;
const [MSG_PEEK, MSG_DONTWAIT] = [2, 0x40];
const EMPTY = new Uint8Array(0);

/** Bytes between two ends of this process, or between this process and a child (children.js). */
export class Pipe {
  chunks = [];
  readers = 1;
  writers = 1;
  /** Set when a child process holds the write end: data may still arrive while Python waits. */
  external = false;
  /** Set when a child process holds the read end. */
  forward = null;

  get readable() {
    return this.chunks.length > 0 || this.writers <= 0;
  }
  push(bytes) {
    if (bytes.length) this.chunks.push(bytes);
  }
  write(bytes) {
    if (this.forward) this.forward(bytes);
    else if (this.readers <= 0) throw Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    else this.push(bytes.slice());
    return bytes.length;
  }
  /** Bytes, empty at the end of the stream, null when it is empty for now. */
  read(len, peek) {
    const first = this.chunks[0];
    if (!first) return this.writers > 0 ? null : EMPTY;
    const part = first.subarray(0, len);
    if (!peek) {
      if (part.length === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(part.length);
    }
    return part;
  }
  closeWriter() {
    if (--this.writers <= 0) this.onEnd?.();
  }
}

/** Names of outside hosts ↔ the made-up addresses Python sees (198.18.0.0/15 is reserved for tests). */
class Names {
  byName = new Map();
  byAddress = new Map();
  local = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', '0.0.0.0', '127.0.0.1', '::1', '::']);

  lookup(name) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(name) || name.includes(':')) return name;
    const n = name.toLowerCase().replace(/\.$/, '');
    if (this.local.has(n) || n.endsWith('.localhost')) return '127.0.0.1';
    if (!this.byName.has(n)) {
      const id = this.byName.size + 1;
      const address = `198.${18 + (id >> 16)}.${(id >> 8) & 255}.${id & 255}`;
      this.byName.set(n, address);
      this.byAddress.set(address, n);
    }
    return this.byName.get(n);
  }
  isLocal(address) {
    const a = address.replace(/^::ffff:/, '');
    return this.local.has(a) || a.startsWith('127.');
  }
}

export function installSockets(em, children, hostname) {
  const { FS, SOCKFS, PIPEFS, DNS, ERRNO_CODES, wasmImports } = em;
  const fail = (code) => new FS.ErrnoError(ERRNO_CODES[code] ?? ERRNO_CODES.EIO);
  const attempt = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof FS.ErrnoError || !e.code) throw e;
      throw fail(e.code);
    }
  };
  const names = new Names();
  names.local.add(hostname);
  DNS.lookup_name = (name) => names.lookup(name);
  DNS.lookup_addr = (address) => names.byAddress.get(address) ?? null;

  const view = (buffer, offset, length) => new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
  const nonblocking = (stream) => (stream.flags & O_NONBLOCK) !== 0;
  const FIONBIO = 0x5421;
  const FIONREAD = 0x541b;
  const ioctl = (stream, request, arg) => {
    if (request === FIONBIO) {
      if (em.HEAP32[arg >>> 2]) stream.flags |= O_NONBLOCK;
      else stream.flags &= ~O_NONBLOCK;
      return 0;
    }
    if (request === FIONREAD) {
      const pipe = stream.node.pipe ?? stream.node.sock?.rx;
      em.HEAP32[arg >>> 2] = pipe?.chunks.reduce((n, c) => n + c.length, 0) ?? 0;
      return 0;
    }
    return -ERRNO_CODES.ENOTTY;
  };

  /** Read from a Pipe, waiting unless told not to. */
  const readPipe = (pipe, len, wait, peek) => {
    for (;;) {
      const data = pipe.read(len, peek);
      if (data) return data;
      // Only a child process can still write to a pipe while Python is blocked on it.
      if (!wait) throw fail('EAGAIN');
      if (!pipe.external) throw fail('EDEADLK');
      children.pump(-1);
    }
  };

  // ---------------------------------------------------------------------------------- pipes
  const pipeOps = {
    getattr: (stream) => {
      const t = new Date(0);
      return { dev: 14, ino: stream.node.id, mode: 0o10600, nlink: 1, uid: 0, gid: 0, rdev: 0, size: 0, atime: t, mtime: t, ctime: t, blksize: 4096, blocks: 0 };
    },
    dup: (stream) => void stream.shared.refs++,
    read(stream, buffer, offset, length) {
      const data = readPipe(stream.node.pipe, length, !nonblocking(stream));
      view(buffer, offset, length).set(data);
      return data.length;
    },
    write: (stream, buffer, offset, length) => attempt(() => stream.node.pipe.write(view(buffer, offset, length))),
    close(stream) {
      if (--stream.shared.refs) return;
      if (stream.flags & 1) stream.node.pipe.closeWriter();
      else stream.node.pipe.readers--;
    },
    poll(stream, wait) {
      const { pipe } = stream.node;
      if (stream.flags & 1) return pipe.forward || pipe.readers > 0 ? POLLOUT : POLLOUT | POLLERR;
      if (pipe.external) wait.children = true;
      return (pipe.chunks.length ? POLLIN : 0) | (pipe.writers <= 0 ? POLLHUP : 0);
    },
    ioctl,
    fsync() {},
  };
  let serial = 0;
  const open = (root, mode, flags, ops, fields) => {
    const node = Object.assign(new FS.FSNode(root, `${mode === 4096 ? 'pipe' : 'socket'}:[${++serial}]`, mode, 0), fields);
    const stream = FS.createStream({ path: node.name, node, flags, seekable: false, stream_ops: ops });
    stream.shared.refs = 1;
    return stream;
  };
  PIPEFS.createPipe = () => {
    const pipe = new Pipe();
    const [r, w] = [0, 1].map((flags) => open(PIPEFS.root, 4096, flags, pipeOps, { pipe }));
    return { readable_fd: r.fd, writable_fd: w.fd };
  };

  // -------------------------------------------------------------------------------- sockets
  // A socket is one of: unconnected, listening (`port`, `listening`), connected inside the
  // container (`id`), connected to the outside (`remote`), or half of a socketpair (`rx`, `tx`).
  const loopback = (sock) => (sock.family === AF_INET6 ? '::1' : '127.0.0.1');
  const anyPort = (sock) => {
    if (sock.port === 0) sock.port = attempt(() => net.listen(0));
    return sock.port;
  };
  let ephemeral = 49152;

  const recv = (stream, len, flags = 0) => {
    const { sock } = stream.node;
    const wait = !nonblocking(stream) && !(flags & MSG_DONTWAIT);
    const peek = !!(flags & MSG_PEEK);
    if (sock.rx) return readPipe(sock.rx, len, wait, peek);
    if (sock.readShut) return EMPTY;
    if (sock.remote) {
      const data = attempt(() => sock.remote.read(len, peek));
      if (data) return data;
      if (!wait) throw fail('EAGAIN');
      if (!sock.remote.requested) sock.remote.silent();
      throw fail('ETIMEDOUT'); // the far end answers as soon as a request is complete
    }
    if (sock.id === undefined) throw fail('ENOTCONN');
    const data = attempt(() => net.recv(sock.id, Math.min(len, 1 << 20), wait ? undefined : 0, peek));
    if (!data) throw fail('EAGAIN');
    return data;
  };
  const send = (stream, bytes) => {
    const { sock } = stream.node;
    if (sock.writeShut) throw fail('EPIPE');
    if (sock.tx) return attempt(() => sock.tx.write(bytes));
    if (sock.remote) return attempt(() => sock.remote.write(bytes));
    if (sock.type === SOCK_DGRAM) throw fail('ENETUNREACH');
    if (sock.id === undefined) throw fail('ENOTCONN');
    attempt(() => net.send(sock.id, bytes));
    return bytes.length;
  };

  const socketOps = {
    getattr: (stream) => ({ ...pipeOps.getattr(stream), mode: 0o140777 }),
    dup: pipeOps.dup,
    read(stream, buffer, offset, length) {
      const data = recv(stream, length);
      view(buffer, offset, length).set(data);
      return data.length;
    },
    write: (stream, buffer, offset, length) => send(stream, view(buffer, offset, length)),
    close(stream) {
      if (--stream.shared.refs) return;
      const { sock } = stream.node;
      if (sock.port) attempt(() => net.unlisten(sock.port));
      if (sock.id !== undefined) attempt(() => net.close(sock.id));
      sock.tx?.closeWriter();
      if (sock.rx) sock.rx.readers--;
    },
    poll(stream, wait) {
      const { sock } = stream.node;
      if (sock.listening) {
        wait.ports.push(sock.port);
        return wait.ready?.ports.includes(sock.port) ? POLLIN : 0;
      }
      if (sock.rx) return pipeOps.poll({ flags: 0, node: { pipe: sock.rx } }, wait) | (sock.tx.readers > 0 || sock.tx.forward ? POLLOUT : POLLOUT | POLLERR);
      if (sock.remote) return POLLOUT | (sock.remote.readable ? POLLIN : 0);
      if (sock.id === undefined) return sock.type === SOCK_DGRAM ? POLLOUT : POLLOUT | POLLHUP;
      wait.socks.push(sock.id);
      return POLLOUT | (wait.ready?.socks.includes(sock.id) ? POLLIN : 0);
    },
    ioctl,
    fsync() {},
  };
  const createSocket = (family, type, protocol, fields) => {
    const nonblock = type & O_NONBLOCK;
    type &= 15;
    if (![AF_INET, AF_INET6].includes(family)) throw fail('EAFNOSUPPORT');
    if (type !== SOCK_STREAM && type !== SOCK_DGRAM) throw fail('EPROTONOSUPPORT');
    const sock = { family, type, protocol, saddr: '', sport: 0, ...fields };
    sock.stream = open(SOCKFS.root, 49152, 2 | nonblock, socketOps, { sock });
    return sock;
  };
  SOCKFS.createSocket = createSocket;
  SOCKFS.stream_ops = socketOps;
  SOCKFS.getSocket = (fd) => FS.getStream(fd)?.node.sock ?? null;

  const socketOf = (fd) => {
    const sock = SOCKFS.getSocket(fd);
    if (!sock) throw fail(FS.getStream(fd) ? 'ENOTSOCK' : 'EBADF');
    return sock;
  };
  const readAddress = (sock, ptr, len) => {
    const info = em.readSockaddr(ptr, len);
    if (info.errno) throw new FS.ErrnoError(info.errno);
    return { address: info.addr.replace(/^::ffff:(?=\d+\.)/, ''), port: info.port };
  };
  const writeAddress = (sock, ptr, lenPtr, address, port) => {
    if (!ptr) return;
    const v6 = sock.family === AF_INET6;
    em.writeSockaddr(ptr, sock.family, v6 && !address.includes(':') ? `::ffff:${address}` : address, port, lenPtr);
  };

  // --------------------------------------------------------------------------- system calls
  const calls = {
    ___syscall_socket: (family, type, protocol) => createSocket(family, type, protocol).stream.fd,
    ___syscall_bind(fd, ptr, len) {
      const sock = socketOf(fd);
      if (sock.port !== undefined) throw fail('EINVAL');
      const { address, port } = readAddress(sock, ptr >>> 0, len >>> 0);
      if (sock.type === SOCK_STREAM) {
        if (!names.isLocal(address)) throw fail('EADDRNOTAVAIL');
        // The port is taken here, so that a second server fails in bind() like everywhere else.
        // Port 0 gets its number when someone asks for it.
        sock.port = port && attempt(() => net.listen(port));
      }
      sock.saddr = address;
      sock.sport = port;
      return 0;
    },
    ___syscall_listen(fd) {
      const sock = socketOf(fd);
      sock.port ??= 0;
      anyPort(sock);
      sock.listening = true;
      return 0;
    },
    ___syscall_accept4(fd, ptr, lenPtr, flags) {
      const sock = socketOf(fd);
      if (!sock.listening) throw fail('EINVAL');
      const c = attempt(() => net.accept(sock.port, nonblocking(sock.stream) ? 0 : undefined));
      if (!c) throw fail('EAGAIN');
      const peer = createSocket(sock.family, sock.type | (flags & O_NONBLOCK), sock.protocol, {
        id: c.id, saddr: loopback(sock), sport: sock.port, daddr: loopback(sock), dport: c.remotePort,
      });
      writeAddress(peer, ptr >>> 0, lenPtr >>> 0, peer.daddr, peer.dport);
      return peer.stream.fd;
    },
    ___syscall_connect(fd, ptr, len) {
      const sock = socketOf(fd);
      if (sock.id !== undefined || sock.remote || sock.rx) throw fail('EISCONN');
      const { address, port } = readAddress(sock, ptr >>> 0, len >>> 0);
      if (sock.type === SOCK_STREAM) {
        if (names.isLocal(address)) sock.id = attempt(() => net.connect(port));
        else sock.remote = new RemoteHttp(names.byAddress.get(address) ?? address, port);
      }
      sock.saddr = loopback(sock);
      sock.sport ||= ephemeral++;
      sock.daddr = address;
      sock.dport = port;
      return 0;
    },
    ___syscall_getsockname(fd, ptr, lenPtr) {
      const sock = socketOf(fd);
      if (sock.port !== undefined) sock.sport = anyPort(sock);
      writeAddress(sock, ptr >>> 0, lenPtr >>> 0, sock.saddr || (sock.family === AF_INET6 ? '::' : '0.0.0.0'), sock.sport);
      return 0;
    },
    ___syscall_getpeername(fd, ptr, lenPtr) {
      const sock = socketOf(fd);
      if (!sock.daddr && !sock.rx) throw fail('ENOTCONN');
      writeAddress(sock, ptr >>> 0, lenPtr >>> 0, sock.daddr, sock.dport);
      return 0;
    },
    ___syscall_getsockopt(fd, level, name, ptr, lenPtr) {
      const sock = socketOf(fd);
      // SO_TYPE, SO_PROTOCOL, SO_DOMAIN, SO_ACCEPTCONN; SO_ERROR and everything else is 0
      const values = { 3: sock.type, 38: sock.protocol || 6, 39: sock.family, 30: sock.listening ? 1 : 0 };
      em.HEAP32[ptr >>> 2] = level === 1 ? (values[name] ?? 0) : 0;
      em.HEAP32[lenPtr >>> 2] = 4;
      return 0;
    },
    ___syscall_setsockopt: (fd) => (socketOf(fd), 0),
    ___syscall_shutdown(fd, how) {
      const sock = socketOf(fd);
      if (how !== 1) sock.readShut = true;
      if (how !== 0 && !sock.writeShut) {
        sock.writeShut = true;
        if (sock.id !== undefined) attempt(() => net.shutdown(sock.id));
        sock.tx?.closeWriter();
      }
      return 0;
    },
    ___syscall_recvfrom(fd, buf, len, flags, ptr, lenPtr) {
      const sock = socketOf(fd);
      const data = recv(sock.stream, len >>> 0, flags);
      em.HEAPU8.set(data, buf >>> 0);
      writeAddress(sock, ptr >>> 0, lenPtr >>> 0, sock.daddr ?? '0.0.0.0', sock.dport ?? 0);
      return data.length;
    },
    ___syscall_sendto: (fd, message, length) => send(socketOf(fd).stream, em.HEAPU8.subarray(message >>> 0, (message >>> 0) + (length >>> 0))),
    ___syscall_recvmsg(fd, message, flags) {
      const sock = socketOf(fd);
      const m = (message >>> 0) >>> 2;
      const [iov, count] = [em.HEAPU32[m + 2] >>> 2, em.HEAP32[m + 3]];
      let total = 0;
      for (let i = 0; i < count; i++) total += em.HEAPU32[iov + 2 * i + 1];
      const data = recv(sock.stream, total, flags);
      for (let i = 0, at = 0; i < count && at < data.length; i++) {
        const part = data.subarray(at, at + em.HEAPU32[iov + 2 * i + 1]);
        em.HEAPU8.set(part, em.HEAPU32[iov + 2 * i]);
        at += part.length;
      }
      em.HEAP32[m + 5] = 0; // no control data
      return data.length;
    },
    ___syscall_sendmsg(fd, message) {
      const { stream } = socketOf(fd);
      const m = (message >>> 0) >>> 2;
      const [iov, count] = [em.HEAPU32[m + 2] >>> 2, em.HEAP32[m + 3]];
      const parts = [];
      for (let i = 0; i < count; i++) {
        const at = em.HEAPU32[iov + 2 * i];
        parts.push(em.HEAPU8.subarray(at, at + em.HEAPU32[iov + 2 * i + 1]));
      }
      return send(stream, concat(parts));
    },
    ___syscall_poll(ptr, count, timeout) {
      const at = ptr >>> 0;
      const fds = [];
      for (let i = 0; i < count; i++) fds.push({ fd: em.HEAP32[(at + 8 * i) >>> 2], events: em.HEAP16[(at + 8 * i + 4) >>> 1] });
      const ready = poll(fds, timeout);
      fds.forEach((f, i) => (em.HEAP16[(at + 8 * i + 6) >>> 1] = f.revents));
      return ready;
    },
  };

  /** poll(2) on a list of `{ fd, events }`; sets `revents` and returns how many are ready. */
  const poll = (fds, timeout) => {
    const deadline = timeout < 0 ? Infinity : performance.now() + timeout;
    const scan = (ready) => {
      const wait = { ports: [], socks: [], children: false, ready };
      let count = 0;
      for (const f of fds) {
        const stream = f.fd < 0 ? null : FS.getStream(f.fd);
        const now = stream ? (stream.stream_ops.poll?.(stream, wait) ?? POLLIN | POLLOUT) : f.fd < 0 ? 0 : POLLNVAL;
        f.revents = now & (f.events | POLLERR | POLLHUP | POLLNVAL);
        if (f.revents) count++;
      }
      return { count, wait };
    };
    for (;;) {
      children.pump(0);
      let { count, wait } = scan(null);
      const left = Math.max(0, deadline - performance.now());
      const network = wait.ports.length + wait.socks.length > 0;
      if (network) {
        // The kernel knows which sockets are readable, and wakes the process when one becomes so.
        // A child's output can't do that: look for it every few ms.
        const ms = count ? 0 : wait.children ? Math.min(left, 10) : left === Infinity ? -1 : left;
        ({ count } = scan(net.poll({ ports: wait.ports, socks: wait.socks, timeout: ms })));
      }
      if (count || performance.now() >= deadline) return count;
      if (network) continue;
      if (wait.children) children.pump(left === Infinity ? -1 : left);
      else sleep(Math.min(left, 1 << 30));
    }
  };

  const install = (name, fn) => {
    const wrapped = (...args) => {
      try {
        return fn(...args);
      } catch (e) {
        if (e.name !== 'ErrnoError') throw e;
        return -e.errno;
      }
    };
    wrapped.sig = wasmImports[name].sig;
    wasmImports[name] = wrapped;
  };
  for (const [name, fn] of Object.entries(calls)) {
    const key = name.slice(1); // imports have two leading underscores
    if (key in wasmImports) install(key, fn);
    else if (name in wasmImports) install(name, fn);
    // The others are stubs inside the wasm module; _owc.py patches Python instead.
  }
  const fcntl = wasmImports.__syscall_fcntl64;
  const F_SETFL = 4;
  wasmImports.__syscall_fcntl64 = Object.assign(
    (fd, cmd, varargs) => {
      const stream = FS.getStream(fd);
      // Emscripten's F_SETFL can only add flags.
      if (cmd === F_SETFL && stream) stream.flags &= ~(O_NONBLOCK | 1024);
      return fcntl(fd, cmd, varargs);
    },
    { sig: fcntl.sig },
  );

  const call = (fn, ...args) => {
    try {
      return fn(...args);
    } catch (e) {
      if (e.name !== 'ErrnoError') throw e;
      return -e.errno;
    }
  };
  return {
    shutdown: (fd, how) => call(calls.___syscall_shutdown, fd, how),
    /** A connected pair: its two fds, or a negative errno. */
    socketpair(type) {
      const [a, b] = [new Pipe(), new Pipe()];
      const fields = { saddr: '127.0.0.1', daddr: '127.0.0.1', dport: 0 };
      return [createSocket(AF_INET, type, 0, { ...fields, rx: a, tx: b }).stream.fd, createSocket(AF_INET, type, 0, { ...fields, rx: b, tx: a }).stream.fd];
    },
    isRemote: (fd) => !!SOCKFS.getSocket(fd)?.remote,
  };
}
