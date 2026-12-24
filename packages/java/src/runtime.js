// Runs a compiled Java program: loads its wasm with TeaVM's runtime and connects it to the
// container. The functions of the `owc` import module are declared in classlib/owc/rt/Host.java.
//
// TeaVM's threads are coroutines that take turns. A thread that has to wait hands an event to the
// host (`teavmAsync.offer`) and returns; running the event resumes it. TeaVM uses setTimeout for
// that. Here `runEvents` does it instead: it runs what is due and otherwise blocks this process in
// a syscall until a timer expires or a socket is ready, whichever comes first.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fetchSync, loadAsset, net, sleep } from 'owc:host';
import { load } from '../vendor/compiler.wasm-runtime.js';
import { MAIN_CLASS, resourceFinder } from './compiler.js';

const SOCKET = 1;
const PORT = 2;
const STDIN = 3;
const FLUSH_AT = 16384;
/** How often to look at sockets while also waiting for stdin, which no syscall can combine. */
const STDIN_POLL_MS = 10;

const enc = new TextEncoder();
const EMPTY = new Uint8Array(0);
const int8 = (b) => new Int8Array(b.buffer, b.byteOffset, b.byteLength);
const uint8 = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
/** Lists cross the border as strings in which every item ends with NUL. */
const join = (list) => list.map((s) => `${s}\0`).join('');
const split = (s) => s.split('\0').slice(0, -1);

/** A stack without the frames below the program's main method or its threads' run methods. */
function ownFrames(frames) {
  const end = frames.findIndex((f) => /^(owc\.rt\.Boot|org\.teavm\.runtime\.)/.test(f.className) || f.className.includes(MAIN_CLASS));
  const own = end < 0 ? frames : frames.slice(0, end);
  while (own.length && own.at(-1).className === 'java.lang.Thread') own.pop();
  return own.filter((f) => !f.className.startsWith('java.lang.Throwable'));
}

export async function runProgram(wasm, args, properties) {
  /** Threads that keep the program running: the main thread and others that are not daemons. */
  let userThreads = 1;
  let failed = false;

  // ---------------------------------------------------------------- output
  const out = { 1: { parts: [], size: 0 }, 2: { parts: [], size: 0 } };
  const isTTY = { 1: process.stdout.isTTY, 2: true };
  const flush = (fd) => {
    const o = out[fd];
    if (!o.size) return;
    const bytes = new Uint8Array(o.size);
    let at = 0;
    for (const p of o.parts) {
      bytes.set(p, at);
      at += p.length;
    }
    o.parts = [];
    o.size = 0;
    for (let off = 0; off < bytes.length; ) off += fs.writeSync(fd, bytes.subarray(off));
  };
  const flushAll = () => {
    flush(1);
    flush(2);
  };
  const output = (fd, bytes) => {
    // Keep the order of the two streams, as programs print to both.
    flush(fd === 1 ? 2 : 1);
    const o = out[fd];
    o.parts.push(bytes);
    o.size += bytes.length;
    if (o.size >= FLUSH_AT || (isTTY[fd] && bytes.includes(10))) flush(fd);
  };
  const exit = (code) => {
    flushAll();
    process.exit(code);
  };

  // ---------------------------------------------------------------- events
  let nextEvent = 1;
  const events = new Map();
  const ready = (e) => {
    const w = e.wait;
    if (!w) return false;
    if (w.kind === STDIN) return stdin.length > 0 || stdinEnd;
    return w.ready;
  };
  const teavmAsync = {
    offer(instance, fn, time) {
      const id = nextEvent++;
      events.set(id, { id, instance, fn, time });
      return id;
    },
    kill: (id) => void events.delete(id),
  };
  const run = (e, timedOut) => {
    events.delete(e.id);
    woken = !timedOut;
    e.fn(e.instance);
  };
  let woken = false;

  // stdin is read with a blocking syscall when nothing else can happen in the meantime, and
  // through process.stdin, with this process' event loop running, otherwise.
  let stdin = EMPTY;
  let stdinEnd = false;
  let stdinStream = null;
  let onStdin = () => {};
  const stdinData = (chunk) => {
    const b = new Uint8Array(stdin.length + chunk.length);
    b.set(stdin);
    b.set(chunk, stdin.length);
    stdin = b;
    onStdin();
  };
  const readStdin = () => {
    const b = new Uint8Array(65536);
    const n = fs.readSync(0, b, 0, b.length, null);
    if (n) stdinData(b.subarray(0, n));
    else stdinEnd = true;
  };
  const openStdin = () => {
    stdinStream = process.stdin;
    stdinStream.on('data', (d) => stdinData(typeof d === 'string' ? enc.encode(d) : d));
    stdinStream.on('end', () => {
      stdinEnd = true;
      onStdin();
    });
  };

  /** Run events until the program ends: every thread that is not a daemon has finished. */
  const runEvents = async () => {
    while (userThreads > 0) {
      // Everything that is due, oldest first. Events added meanwhile are for the next round.
      const now = Date.now();
      const due = [...events.values()].filter((e) => e.time <= now || ready(e) || e.wait?.until <= now);
      if (due.length) {
        due.sort((a, b) => Math.min(a.time, now) - Math.min(b.time, now) || a.id - b.id);
        for (const e of due) {
          if (events.has(e.id)) run(e, !!e.wait && !ready(e));
          if (userThreads <= 0) return;
        }
        if (events.values().some((e) => e.time <= now)) {
          pollSockets(0);
          continue;
        }
      }
      flushAll();
      let next = Infinity;
      let sockets = false;
      let wantsStdin = false;
      for (const e of events.values()) {
        next = Math.min(next, e.wait ? (e.wait.until ?? Infinity) : e.time);
        if (e.wait?.kind === STDIN) wantsStdin = true;
        else if (e.wait) sockets = true;
      }
      const timeout = next === Infinity ? undefined : Math.max(0, next - Date.now());
      if (wantsStdin && !stdinStream && !sockets && timeout === undefined) {
        readStdin();
      } else if (wantsStdin) {
        if (!stdinStream) openStdin();
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, sockets ? STDIN_POLL_MS : Math.min(timeout ?? 1000, 1000));
          onStdin = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (sockets) pollSockets(0);
      } else {
        // Without a timer or socket this waits forever, like a JVM whose threads all wait for each other.
        pollSockets(timeout);
      }
    }
  };
  const pollSockets = (timeout) => {
    const waits = [...events.values()].map((e) => e.wait).filter((w) => w && w.kind !== STDIN && !w.ready);
    if (!waits.length) {
      if (timeout === undefined) sleep(2 ** 31 - 1);
      else if (timeout > 0) sleep(timeout);
      return;
    }
    const of = (kind) => waits.filter((w) => w.kind === kind).map((w) => w.handle);
    const r = net.poll({ ports: of(PORT), socks: of(SOCKET), timeout });
    for (const w of waits) w.ready = (w.kind === PORT ? r.ports : r.socks).includes(w.handle);
  };
  /** Threads waiting for a handle that is being closed must find out. */
  const wake = (kind, handle) => {
    for (const { wait: w } of events.values()) if (w?.kind === kind && w.handle === handle) w.ready = true;
  };

  // ---------------------------------------------------------------- the `owc` module
  let error = '';
  /** Run a fallible operation; on an exception remember its message and return `failure`. */
  const attempt = (failure, fn) => {
    try {
      return fn();
    } catch (e) {
      error = e.message;
      return failure;
    }
  };
  let stat = null;
  let accepted = null;
  let result = { text: '', bytes: [] };
  const cwd = properties['user.dir'];
  const abs = (p) => (p.startsWith('/') ? p : `${cwd}/${p}`);

  const findResource = resourceFinder(properties['java.class.path']);

  const owc = {
    print: (fd, text) => output(fd, enc.encode(text)),
    writeStdio: (fd, b) => output(fd, uint8(b).slice()),
    flush: flushAll,
    readStdin(length) {
      if (!stdin.length && !stdinEnd) readStdin();
      const b = stdin.slice(0, length);
      stdin = stdin.subarray(b.length);
      return int8(b);
    },
    stdinAvailable: () => (stdin.length ? stdin.length : stdinEnd ? -1 : 0),
    park(id, kind, handle, timeout) {
      events.get(id).wait = { kind, handle, until: timeout > 0 ? Date.now() + timeout : undefined, ready: false };
    },
    woken: () => woken,
    property: (name) => properties[name] ?? null,
    environment: () => join(Object.entries(process.env).map(([k, v]) => `${k}=${v}`)),
    userThreads: (change) => void (userThreads += change),
    failed: () => void (failed = true),
    error: () => error,

    stat(path) {
      stat = fs.statSync(abs(path), { throwIfNoEntry: false });
      return !stat ? 0 : stat.isDirectory() ? 2 : 1;
    },
    statSize: () => stat.size,
    statTime: () => stat.mtimeMs,
    list: (path) => attempt(null, () => join(fs.readdirSync(abs(path)))),
    access: (path, mode) => attempt(false, () => (fs.accessSync(abs(path), mode), true)),
    realpath: (path) => attempt(null, () => fs.realpathSync(abs(path))),
    createFile: (path) =>
      attempt(-1, () => {
        if (fs.existsSync(abs(path))) return 0;
        fs.closeSync(fs.openSync(abs(path), 'wx'));
        return 1;
      }),
    mkdir: (path) => attempt(false, () => (fs.mkdirSync(abs(path)), true)),
    remove: (path) =>
      attempt(false, () => {
        const p = abs(path);
        if (fs.lstatSync(p).isDirectory()) fs.rmdirSync(p);
        else fs.unlinkSync(p);
        return true;
      }),
    rename: (from, to) => attempt(false, () => (fs.renameSync(abs(from), abs(to)), true)),
    setTime: (path, ms) => attempt(false, () => (fs.utimesSync(abs(path), ms / 1000, ms / 1000), true)),
    setReadOnly: (path, on) =>
      attempt(false, () => {
        const { mode } = fs.statSync(abs(path));
        fs.chmodSync(abs(path), on ? mode & ~0o222 : mode | 0o200);
        return true;
      }),
    // Append mode is up to the caller, who writes at explicit positions.
    open: (path, readable, writable, append) => attempt(-1, () => fs.openSync(abs(path), !writable ? 'r' : append ? 'r+' : 'w+')),
    read: (fd, position, length) =>
      attempt(null, () => {
        const b = new Uint8Array(Math.max(0, Math.min(length, fs.fstatSync(fd).size - position)));
        return int8(b.length ? b.subarray(0, fs.readSync(fd, b, 0, b.length, position)) : b);
      }),
    write: (fd, position, b) => attempt(-1, () => (b.length ? fs.writeSync(fd, uint8(b), 0, b.length, position) : 0)),
    size: (fd) => fs.fstatSync(fd).size,
    resize: (fd, size) => attempt(false, () => (fs.ftruncateSync(fd, size), true)),
    close: (fd) => fs.closeSync(fd),

    listen: (port) => attempt(-1, () => net.listen(port)),
    accept: (port) =>
      attempt(-1, () => {
        accepted = net.accept(port, 0);
        return accepted ? accepted.id : 0;
      }),
    acceptedPort: () => accepted.remotePort,
    unlisten(port) {
      attempt(null, () => net.unlisten(port));
      wake(PORT, port);
    },
    connect: (port) => attempt(-1, () => net.connect(port)),
    receive(id, length) {
      try {
        const b = net.recv(id, length, 0);
        return b && int8(b);
      } catch {
        return int8(EMPTY); // closed
      }
    },
    send: (id, b) => attempt(false, () => (net.send(id, uint8(b)), true)),
    shutdown: (id) => attempt(null, () => net.shutdown(id)),
    closeSocket(id) {
      attempt(null, () => net.close(id));
      wake(SOCKET, id);
    },

    fetch: (url, method, headers, body) =>
      attempt(-1, () => {
        flushAll();
        const list = split(headers);
        const r = fetchSync(url, {
          method,
          headers: Object.fromEntries(list.flatMap((name, i) => (i % 2 ? [] : [[name, list[i + 1]]]))),
          body: body ? uint8(body) : undefined,
        });
        result = { text: join(r.headers.flat()), bytes: [r.body] };
        return r.status;
      }),
    spawn: (command, directory, environment, input, inherit) =>
      attempt(-1, () => {
        flushAll();
        const [file, ...rest] = split(command);
        const env = Object.fromEntries(split(environment).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
        const stdio = [inherit & 1 ? 'inherit' : 'pipe', inherit & 2 ? 'inherit' : 'pipe', inherit & 4 ? 'inherit' : 'pipe'];
        const r = spawnSync(file, rest, { cwd: directory ? abs(directory) : cwd, env, input: inherit & 1 ? undefined : uint8(input), stdio });
        if (r.error) throw r.error;
        result = { text: '', bytes: [r.stdout ?? EMPTY, r.stderr ?? EMPTY] };
        return r.status ?? 128 + 9;
      }),
    resultText: () => result.text,
    resultBytes: (i) => int8(result.bytes[i]),
    digest(algorithm, b) {
      try {
        return int8(createHash(algorithm.replace(/^SHA-/i, 'sha').toLowerCase()).update(uint8(b)).digest());
      } catch {
        return null;
      }
    },
    resource(name) {
      const data = findResource(name);
      return data && int8(data);
    },
    httpDate: () => new Date().toUTCString(),
  };

  // ---------------------------------------------------------------- run
  const program = await load(int8(wasm), {
    noAutoImports: true,
    // Finds class, method and line for the addresses in a stack, from debug information in the module.
    stackDeobfuscator: { enabled: true, path: int8(loadAsset('java/deobfuscator.wasm')) },
    installImports(imports) {
      Object.assign(imports, { owc, teavmAsync });
      imports.teavm.kill = exit;
      const { takeStackTrace } = imports.teavm;
      imports.teavm.takeStackTrace = (name) => {
        const trace = takeStackTrace(name);
        return { getStack: () => ownFrames(trace.getStack()) };
      };
    },
  });

  Error.stackTraceLimit = 200;
  try {
    program.exports.main(args);
    await runEvents();
  } catch (e) {
    flushAll();
    // Boot.java catches what Java code throws, so this is the engine: a stack overflow, no memory.
    console.error(`Exception in thread "main" ${/call stack/i.test(e?.message) ? 'java.lang.StackOverflowError' : (e?.stack ?? e)}`);
    exit(1);
  }
  exit(failed ? 1 : 0);
}
