// node:child_process — processes are spawned by the kernel (Node workers, or native
// programs such as the shell, npm and coreutils).
import EventEmitter from './events.js';
import { Readable, Writable } from './stream.js';
import { Buffer } from './buffer.js';
import { sys, sysRaw, msg, on, ref, unref } from '../runtime/rt.js';
import process from '../runtime/process-core.js';
import { encodeIpc, decodeIpc } from '../runtime/ipc.js';

const children = new Map();

on('childData', (m, bin) => {
  const c = children.get(m.pid);
  const s = m.fd === 1 ? c?.stdout : c?.stderr;
  s?.push(Buffer.from(bin));
});
on('childEnd', (m) => {
  const c = children.get(m.pid);
  const s = m.fd === 1 ? c?.stdout : c?.stderr;
  s?.push(null);
});
on('childExit', (m) => {
  const c = children.get(m.pid);
  if (c) c._onExit(m.code, m.signal);
});
// IPC (fork / stdio 'ipc'): JSON text (Node's default 'json' serialization), or structured clone
// semantics with `serialization: 'advanced'` (runtime/structured.js).
on('childIpc', (m, bin) => {
  const c = children.get(m.pid);
  if (!c || !c.connected) return;
  let value;
  try {
    value = decodeIpc(c._ipcMode, bin);
  } catch {
    return;
  }
  c.emit('message', value, undefined);
});
on('childIpcDisconnect', (m) => children.get(m.pid)?._ipcClosed());

/** Index of the 'ipc' entry in an stdio array, or -1. */
function ipcIndex(stdio) {
  return Array.isArray(stdio) ? stdio.indexOf('ipc') : -1;
}

function normalizeStdio(stdio) {
  if (stdio === undefined || stdio === null) return ['pipe', 'pipe', 'pipe'];
  if (typeof stdio === 'string') return [stdio, stdio, stdio];
  const out = [];
  for (let i = 0; i < 3; i++) {
    let v = stdio[i];
    if (v === undefined || v === null) v = 'pipe';
    if (v === 'overlapped') v = 'pipe';
    if (typeof v === 'object' && v && typeof v.fd === 'number') v = v.fd;
    if (v === process.stdin) v = 'inherit';
    if (v === process.stdout || v === process.stderr) v = 'inherit';
    if (typeof v === 'number') v = v <= 2 ? 'inherit' : v;
    if (v === 'ipc') v = 'pipe';
    out.push(v);
  }
  return out;
}

function buildArgv(file, args, opts) {
  args = args || [];
  if (opts.shell) {
    const cmd = [file, ...args].join(' ');
    const sh = typeof opts.shell === 'string' ? opts.shell : 'sh';
    return [sh, '-c', cmd];
  }
  return [file, ...args.map(String)];
}

function envFor(opts) {
  const env = opts.env || process.env;
  const out = {};
  for (const k of Object.keys(env)) if (env[k] !== undefined) out[k] = String(env[k]);
  return out;
}

function cwdFor(opts) {
  if (!opts.cwd) return undefined;
  const c = opts.cwd instanceof URL ? decodeURIComponent(opts.cwd.pathname) : String(opts.cwd);
  return c;
}

function spawnError(err, file, args) {
  const e = new Error(`spawn ${file} ${err.code || 'ENOENT'}`);
  e.errno = err.errno ?? -2;
  e.code = err.code || 'ENOENT';
  e.syscall = `spawn ${file}`;
  e.path = file;
  e.spawnargs = args || [];
  return e;
}

export class ChildProcess extends EventEmitter {
  constructor() {
    super();
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.connected = false;
    this.stdin = null;
    this.stdout = null;
    this.stderr = null;
    this.stdio = [null, null, null];
    this.spawnfile = '';
    this.spawnargs = [];
    this._refd = false;
    this._openStreams = 0;
  }
  _spawn(file, args, opts) {
    const argv = buildArgv(file, args, opts);
    this.spawnfile = argv[0];
    this.spawnargs = argv;
    const stdio = normalizeStdio(opts.stdio);
    const ipc = ipcIndex(opts.stdio);
    const env = envFor(opts);
    if (ipc >= 0) {
      // How Node tells the child it has an IPC channel (the kernel keys off this too).
      env.NODE_CHANNEL_FD = String(ipc);
      this._ipcMode = opts.serialization === 'advanced' ? 'advanced' : 'json';
      env.NODE_CHANNEL_SERIALIZATION_MODE = this._ipcMode;
    }
    let r;
    try {
      r = sys('spawn', { argv, cwd: cwdFor(opts), env, stdio, detached: !!opts.detached });
    } catch (e) {
      const err = spawnError(e, file, args);
      process.nextTick(() => {
        this.emit('error', err);
        this.emit('close', -2, null);
      });
      this._makeStreams(stdio, true);
      return this;
    }
    this.pid = r.pid;
    children.set(this.pid, this);
    if (ipc >= 0) {
      this.connected = true;
      const self = this;
      this.channel = {
        ref: () => self.ref(),
        unref: () => self.unref(),
        hasRef: () => self._refd,
      };
    }
    this._refd = true;
    ref();
    this._makeStreams(stdio, false);
    if (opts.signal) {
      const onAbort = () => {
        this.kill(opts.killSignal || 'SIGTERM');
        const e = new Error('The operation was aborted');
        e.name = 'AbortError';
        e.code = 'ABORT_ERR';
        this.emit('error', e);
      };
      if (opts.signal.aborted) process.nextTick(onAbort);
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (opts.timeout > 0) {
      const t = globalThis.__owc_nativeSetTimeout(() => this.kill(opts.killSignal || 'SIGTERM'), opts.timeout);
      this.once('exit', () => globalThis.__owc_nativeClearTimeout(t));
    }
    process.nextTick(() => this.emit('spawn'));
    return this;
  }
  _makeStreams(stdio, failed) {
    const pid = () => this.pid;
    if (stdio[0] === 'pipe') {
      this.stdin = new Writable({
        write(chunk, enc, cb) {
          if (pid() !== undefined) msg('childWrite', { pid: pid() }, chunk);
          cb();
        },
        final(cb) {
          if (pid() !== undefined) msg('childEnd', { pid: pid() });
          cb();
        },
      });
      this.stdin.on('error', () => {});
    }
    for (const [i, name] of [[1, 'stdout'], [2, 'stderr']]) {
      if (stdio[i] === 'pipe') {
        const r = new Readable({ read() {} });
        this[name] = r;
        if (failed) process.nextTick(() => r.push(null));
        else {
          this._openStreams++;
          r.once('end', () => this._streamClosed());
          r.once('close', () => {});
        }
      }
    }
    this.stdio = [this.stdin, this.stdout, this.stderr];
  }
  _streamClosed() {
    this._openStreams--;
    this._maybeClose();
  }
  _ipcClosed() {
    if (!this.connected) return;
    this.connected = false;
    this.channel = undefined;
    process.nextTick(() => this.emit('disconnect'));
  }
  _onExit(code, signal) {
    this.exitCode = code;
    this.signalCode = signal ?? null;
    this._ipcClosed();
    children.delete(this.pid);
    this.emit('exit', code, this.signalCode);
    // flush stdout/stderr 'end' before 'close'
    this._exited = true;
    for (const s of [this.stdout, this.stderr]) if (s && !s.readableFlowing && s.listenerCount('data') === 0 && s.listenerCount('readable') === 0) s.resume();
    this._maybeClose();
  }
  _maybeClose() {
    if (this._exited && this._openStreams <= 0 && !this._closed) {
      this._closed = true;
      if (this._refd) {
        this._refd = false;
        unref();
      }
      process.nextTick(() => this.emit('close', this.exitCode, this.signalCode));
    }
  }
  kill(signal = 'SIGTERM') {
    if (this.pid === undefined || this.exitCode !== null) return false;
    if (typeof signal === 'number') signal = { 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM', 1: 'SIGHUP' }[signal] || 'SIGTERM';
    try {
      sys('kill', { pid: this.pid, signal });
      this.killed = true;
      return true;
    } catch {
      return false;
    }
  }
  ref() {
    if (!this._refd && !this._closed) {
      this._refd = true;
      ref();
    }
  }
  unref() {
    if (this._refd) {
      this._refd = false;
      unref();
    }
  }
  send(message, handle, options, cb) {
    if (typeof handle === 'function') [cb, handle] = [handle, undefined];
    else if (typeof options === 'function') [cb, options] = [options, undefined];
    if (message === undefined) {
      const e = new TypeError('The "message" argument must be specified');
      e.code = 'ERR_MISSING_ARGS';
      throw e;
    }
    if (!this.connected) {
      const e = new Error('Channel closed');
      e.code = 'ERR_IPC_CHANNEL_CLOSED';
      if (cb) process.nextTick(cb, e);
      else process.nextTick(() => this.emit('error', e));
      return false;
    }
    // Passing sockets/servers (handles) between processes is not supported; the message still goes.
    msg('ipcSend', { pid: this.pid }, encodeIpc(this._ipcMode, message));
    if (cb) process.nextTick(cb, null);
    return true;
  }
  disconnect() {
    if (!this.connected) {
      const e = new Error('IPC channel is already disconnected');
      e.code = 'ERR_IPC_DISCONNECTED';
      throw e;
    }
    msg('ipcDisconnect', { pid: this.pid });
    this._ipcClosed();
  }
  [Symbol.dispose]() {
    this.kill();
  }
}

function parseSpawnArgs(file, args, opts) {
  if (!Array.isArray(args)) {
    opts = args;
    args = [];
  }
  return [file, args || [], { ...(opts || {}) }];
}

export function spawn(file, args, opts) {
  [file, args, opts] = parseSpawnArgs(file, args, opts);
  return new ChildProcess()._spawn(file, args, opts);
}

export function fork(modulePath, args, opts) {
  [modulePath, args, opts] = parseSpawnArgs(String(modulePath instanceof URL ? modulePath.pathname : modulePath), args, opts);
  const execArgv = opts.execArgv || process.execArgv;
  let stdio = opts.stdio || (opts.silent ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['inherit', 'inherit', 'inherit', 'ipc']);
  if (typeof stdio === 'string') stdio = [stdio, stdio, stdio, 'ipc'];
  if (!stdio.includes('ipc')) {
    const e = new Error('Forked processes must have an IPC channel, missing value \'ipc\' in options.stdio');
    e.code = 'ERR_CHILD_PROCESS_IPC_REQUIRED';
    throw e;
  }
  return spawn(opts.execPath || 'node', [...execArgv, modulePath, ...args], { ...opts, stdio });
}

function toOutput(buf, encoding) {
  if (encoding && encoding !== 'buffer') return buf.toString(encoding);
  return buf;
}

export function spawnSync(file, args, opts) {
  [file, args, opts] = parseSpawnArgs(file, args, opts);
  const argv = buildArgv(file, args, opts);
  const stdio = normalizeStdio(opts.stdio);
  const input = opts.input === undefined ? undefined : typeof opts.input === 'string' ? Buffer.from(opts.input, opts.encoding === 'buffer' ? 'utf8' : opts.encoding || 'utf8') : Buffer.from(opts.input);
  let r;
  try {
    r = sysRaw('spawnSync', { argv, cwd: cwdFor(opts), env: envFor(opts), stdio, timeout: opts.timeout }, input);
  } catch (e) {
    return { pid: 0, output: [null, null, null], stdout: null, stderr: null, status: null, signal: null, error: spawnError(e, argv[0], argv.slice(1)) };
  }
  const v = r.value;
  const all = Buffer.from(r.bin);
  const stdout = all.subarray(0, v.stdoutLen);
  const stderr = all.subarray(v.stdoutLen, v.stdoutLen + v.stderrLen);
  const enc = opts.encoding;
  const out = toOutput(Buffer.from(stdout), enc);
  const err = toOutput(Buffer.from(stderr), enc);
  const res = { pid: v.pid, output: [null, out, err], stdout: out, stderr: err, status: v.status, signal: v.signal ?? null };
  if (v.signal === 'SIGTERM' && opts.timeout) {
    const e = new Error(`spawnSync ${argv[0]} ETIMEDOUT`);
    e.code = 'ETIMEDOUT';
    e.errno = -110;
    res.error = e;
  }
  return res;
}

function checkSync(res, cmdText, opts) {
  if (res.error) throw res.error;
  if (res.status !== 0) {
    let msgText = `Command failed: ${cmdText}`;
    const se = res.stderr && res.stderr.toString();
    if (se) msgText += `\n${se}`;
    const e = new Error(msgText);
    e.status = res.status;
    e.signal = res.signal;
    e.output = res.output;
    e.pid = res.pid;
    e.stdout = res.stdout;
    e.stderr = res.stderr;
    throw e;
  }
  return res.stdout;
}

export function execSync(command, opts = {}) {
  const stdio = opts.stdio || ['pipe', 'pipe', 'inherit'];
  const res = spawnSync(command, [], { ...opts, shell: opts.shell || true, stdio });
  if (Array.isArray(stdio) && stdio[2] === 'inherit' && res.stderr?.length) {
    // stderr was captured by the kernel only if piped; inherit writes directly
  }
  return checkSync(res, command, opts);
}

export function execFileSync(file, args, opts) {
  [file, args, opts] = parseSpawnArgs(file, args, opts);
  const res = spawnSync(file, args, { stdio: ['pipe', 'pipe', 'inherit'], ...opts });
  return checkSync(res, [file, ...args].join(' '), opts);
}

export function exec(command, opts, cb) {
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  return execFile(command, [], { ...opts, shell: opts?.shell || true }, cb);
}

export function execFile(file, args, opts, cb) {
  if (typeof args === 'function') {
    cb = args;
    args = [];
    opts = {};
  } else if (typeof opts === 'function') {
    cb = opts;
    if (!Array.isArray(args)) {
      opts = args || {};
      args = [];
    } else opts = {};
  }
  opts = opts || {};
  const child = spawn(file, args || [], opts);
  const encoding = opts.encoding === undefined ? 'utf8' : opts.encoding;
  const out = [];
  const err = [];
  child.stdout?.on('data', (d) => out.push(d));
  child.stderr?.on('data', (d) => err.push(d));
  let errored = null;
  child.on('error', (e) => {
    errored = e;
  });
  child.on('close', (code, signal) => {
    const stdout = toOutput(Buffer.concat(out), encoding);
    const stderr = toOutput(Buffer.concat(err), encoding);
    if (!cb) return;
    if (errored) return cb(errored, stdout, stderr);
    if (code !== 0 || signal) {
      const cmd = [file, ...(args || [])].join(' ');
      const e = new Error(`Command failed: ${cmd}\n${stderr}`);
      e.code = code;
      e.killed = child.killed;
      e.signal = signal;
      e.cmd = cmd;
      e.stdout = stdout;
      e.stderr = stderr;
      return cb(e, stdout, stderr);
    }
    cb(null, stdout, stderr);
  });
  return child;
}

const kCustom = Symbol.for('nodejs.util.promisify.custom');
const promisified = (fn) =>
  (...a) =>
    new Promise((resolve, reject) => {
      const child = fn(...a, (e, stdout, stderr) => {
        if (e) {
          e.stdout = stdout;
          e.stderr = stderr;
          reject(e);
        } else resolve({ stdout, stderr });
      });
      void child;
    });
exec[kCustom] = promisified(exec);
execFile[kCustom] = promisified(execFile);

const child_process = { ChildProcess, spawn, fork, exec, execFile, spawnSync, execSync, execFileSync };
export default child_process;
