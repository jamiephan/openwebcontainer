// Child processes for `subprocess`. The container reports a child's output and exit to the event
// loop, which never runs while Python does. So a helper thread starts the children and copies what
// they do into shared memory, where the process can wait for it.
/* global OWC_CHILD_THREAD */
import fs from 'node:fs';
import process from 'node:process';
import { Worker } from 'node:worker_threads';
import { invalidate } from './vfs.js';

const SIZE = 1 << 20;
/** Control words: bytes written so far, bytes read so far. */
const [WRITTEN, READ] = [0, 1];
const [SPAWNED, FAILED, DATA, END, EXIT] = [0, 1, 2, 3, 4];

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };
const signalNames = Object.fromEntries(Object.entries(SIGNALS).map(([k, v]) => [v, k]));

export class Children {
  constructor() {
    this.children = new Map(); // id → { pid, targets, status }
    this.nextId = 1;
    this.worker = null;
  }

  _start() {
    if (this.worker) return;
    const shared = new SharedArrayBuffer(16 + SIZE);
    this.ctrl = new Int32Array(shared, 0, 4);
    this.ring = new Uint8Array(shared, 16);
    this.partial = new Uint8Array(0);
    this.worker = new Worker(OWC_CHILD_THREAD, { eval: true, workerData: shared });
    this.worker.unref();
  }

  /** Handle what children did; waits up to `timeout` ms (-1: forever) for something to happen. */
  pump(timeout) {
    if (!this.worker) return;
    const { ctrl, ring } = this;
    let read = ctrl[READ];
    let written = Atomics.load(ctrl, WRITTEN);
    if (written === read) {
      if (!timeout) return;
      Atomics.wait(ctrl, WRITTEN, written, timeout < 0 ? Infinity : timeout);
      written = Atomics.load(ctrl, WRITTEN);
    }
    const size = (written - read) | 0;
    if (!size) return;
    const data = new Uint8Array(this.partial.length + size);
    data.set(this.partial);
    const start = (read >>> 0) % SIZE;
    const first = Math.min(size, SIZE - start);
    data.set(ring.subarray(start, start + first), this.partial.length);
    data.set(ring.subarray(0, size - first), this.partial.length + first);
    Atomics.store(ctrl, READ, written);
    Atomics.notify(ctrl, READ);
    let at = 0;
    while (data.length - at >= 16) {
      const [type, id, value, length] = new Int32Array(data.slice(at, at + 16).buffer);
      if (data.length - at < 16 + length) break;
      this._event(this.children.get(id), type, value, data.slice(at + 16, at + 16 + length));
      at += 16 + length;
    }
    this.partial = data.slice(at);
  }

  _event(child, type, value, data) {
    if (!child) return; // it could not start; its pipes still close
    if (type === SPAWNED) child.pid = value;
    else if (type === FAILED) child.error = new TextDecoder().decode(data);
    else if (type === DATA) child.targets[value]?.write(data);
    else if (type === END) child.targets[value]?.end();
    else if (type === EXIT) {
      const signal = new TextDecoder().decode(data);
      child.onExit?.();
      invalidate();
      child.status = signal ? (SIGNALS[signal] ?? 15) : (value & 255) << 8;
    }
  }

  /**
   * Start a process. `stdio` has, for each of fds 0-2: 'inherit', 'ignore', a kernel fd, or a target
   * `{ write(bytes), end() }` for its output. For stdin, `true` makes a pipe (see write/end).
   * Returns the child, whose `error` is set when it could not start.
   */
  spawn(file, args, { cwd, env, detached }, stdio) {
    this._start();
    const id = this.nextId++;
    const child = { id, pid: 0, status: null, error: null, targets: stdio };
    this.children.set(id, child);
    const options = { cwd, env, detached, stdio: stdio.map((s) => (typeof s === 'object' || s === true ? 'pipe' : s)) };
    this.worker.postMessage({ op: 'spawn', id, file, args, options });
    while (!child.pid && !child.error) this.pump(-1);
    if (child.error) this.children.delete(id);
    return child;
  }
  write(child, data) {
    this.worker.postMessage({ op: 'write', id: child.id, data });
  }
  end(child) {
    this.worker.postMessage({ op: 'end', id: child.id });
  }

  /** waitpid(2): `[pid, status]`, pid 0 when nothing changed yet, null when there is no such child. */
  wait(pid, block) {
    for (;;) {
      const mine = [...this.children.values()].filter((c) => !c.reaped && (pid === -1 || pid === 0 || c.pid === pid));
      if (!mine.length) return null;
      const done = mine.find((c) => c.status !== null);
      if (done) {
        done.reaped = true; // its output may still be on the way, so it stays in the map
        return [done.pid, done.status];
      }
      if (!block) {
        this.pump(0);
        if (!mine.some((c) => c.status !== null)) return [0, 0];
      } else this.pump(-1);
    }
  }
}

/** Connect subprocess' file descriptors to a child, start it, and return its pid or -errno. */
export function forkExec(em, children, { file, args, cwd, env, fds, detached }) {
  const { FS, ERRNO_CODES } = em;
  const files = []; // regular files the child writes to
  let stdin = null;
  const map = (fd, i) => {
    const stream = FS.getStream(fd < 0 ? i : fd);
    if (!stream) return 'ignore';
    const rdev = stream.node.rdev;
    if (rdev >> 8 === 64) {
      const own = rdev & 255;
      if (own === i) return 'inherit';
      if (i) return { write: (data) => void FS.write(stream, data, 0, data.length), end() {} };
      return 'ignore';
    }
    if (rdev === FS.makedev(1, 3)) return 'ignore';
    if (stream.nfd !== undefined) {
      // The offset of a file is Emscripten's, not the kernel's: the child gets the rest of an input
      // file, and appends to an output file.
      if (i === 0) {
        stdin = { data: rest(stream) };
        return true;
      }
      const nfd = fs.openSync(FS.getPath(stream.node), 'a');
      files.push({ stream, nfd });
      return nfd;
    }
    const pipe = stream.node.pipe ?? (i ? stream.node.sock?.tx : stream.node.sock?.rx);
    if (!pipe) return 'ignore';
    if (i === 0) {
      stdin = { pipe };
      return true;
    }
    pipe.writers++;
    pipe.external = true;
    return { write: (data) => pipe.push(data), end: () => pipe.closeWriter() };
  };
  const rest = (stream) => {
    const size = fs.fstatSync(stream.nfd).size - stream.position;
    const data = new Uint8Array(Math.max(0, size));
    if (size > 0) stream.position += fs.readSync(stream.nfd, data, 0, size, stream.position);
    return data;
  };
  const stdio = fds.map(map);
  const child = children.spawn(file, args, { cwd, env, detached }, stdio);
  for (const f of files) fs.closeSync(f.nfd);
  child.onExit = () => {
    for (const { stream } of files) if (stream.fd !== null) stream.position = fs.fstatSync(stream.nfd).size;
  };
  if (child.error) {
    for (const t of stdio) t.end?.();
    return -(ERRNO_CODES[child.error] ?? ERRNO_CODES.ENOENT);
  }
  if (stdin?.data) {
    children.write(child, stdin.data);
    children.end(child);
  } else if (stdin) {
    const { pipe } = stdin;
    for (const c of pipe.chunks.splice(0)) children.write(child, c);
    pipe.forward = (bytes) => (children.write(child, bytes.slice()), bytes.length);
    if (pipe.writers <= 0) children.end(child);
    else if (pipe.external) {
      // `a | b` between two children: Python only passes the bytes on.
      pipe.push = (bytes) => children.write(child, bytes);
      pipe.onEnd = () => children.end(child);
    } else pipe.onEnd = () => children.end(child);
  }
  return child.pid;
}

export function kill(pid, signal) {
  try {
    process.kill(pid, signal ? (signalNames[signal] ?? 'SIGTERM') : 0);
    return true;
  } catch {
    return false;
  }
}
