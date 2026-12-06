// OpenWebContainer — public API (compatible with the @webcontainer/api surface) and the
// main-thread host that drives the Rust/WASM kernel.
//
//   const wc = await WebContainer.boot();
//   await wc.mount({ 'index.js': { file: { contents: 'console.log(1)' } } });
//   const p = await wc.spawn('node', ['index.js']);
//   p.output.pipeTo(new WritableStream({ write: (d) => console.log(d) }));
//   wc.on('server-ready', (port, url) => (iframe.src = url));

import initWasm, { OwcKernel } from '../wasm/owc_wasm.js';
import { WsBridge } from './ws-bridge.js';

const enc = new TextEncoder();
const SAB_DATA_SIZE = 4 << 20;
/** How long a newly opened port must stay open before `server-ready` fires (ms). */
const SERVER_READY_DELAY = 200;

function randomId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

function toBase64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64) {
  const s = atob(b64);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}

function treeToInternal(tree) {
  const out = {};
  for (const [name, node] of Object.entries(tree)) {
    if ('directory' in node) out[name] = { directory: treeToInternal(node.directory) };
    else if (node.file && 'symlink' in node.file) out[name] = { file: { symlink: node.file.symlink } };
    else if (node.file) {
      const c = node.file.contents;
      out[name] = { file: { contents: typeof c === 'string' ? c : { $bytes: toBase64(c instanceof Uint8Array ? c : new Uint8Array(c)) } } };
    }
  }
  return out;
}
function treeToExternal(tree) {
  const out = {};
  for (const [name, node] of Object.entries(tree)) {
    if (node.directory) out[name] = { directory: treeToExternal(node.directory) };
    else if (node.file && 'symlink' in node.file) out[name] = { file: { symlink: node.file.symlink } };
    else if (node.file) {
      const c = node.file.contents;
      out[name] = { file: { contents: typeof c === 'string' ? c : fromBase64(c.$bytes) } };
    }
  }
  return out;
}

function encodeMsg(op, args, bin) {
  const json = enc.encode(JSON.stringify({ op, ...args }));
  const out = new Uint8Array(4 + json.length + (bin ? bin.length : 0));
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  if (bin) out.set(bin, 4 + json.length);
  return out;
}

class DirEnt {
  constructor(name, type) {
    this.name = name;
    this._type = type;
  }
  isFile() {
    return this._type === 1;
  }
  isDirectory() {
    return this._type === 2;
  }
  isSymbolicLink() {
    return this._type === 3;
  }
}

class FileSystemAPI {
  constructor(wc) {
    this._wc = wc;
  }
  get _k() {
    this._wc._assertAlive();
    return this._wc._kernel;
  }
  async readFile(path, encoding) {
    const data = this._k.readFile(path);
    if (encoding === undefined || encoding === null || encoding === 'buffer') return data;
    return new TextDecoder(encoding === 'utf8' ? 'utf-8' : encoding).decode(data);
  }
  async writeFile(path, data, options) {
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const bytes = typeof data === 'string' ? enc.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
    void encoding;
    this._k.writeFile(path, bytes, false);
  }
  async readdir(path, options) {
    const entries = JSON.parse(this._k.readdir(path));
    const encoding = typeof options === 'string' ? options : options?.encoding;
    if (options?.withFileTypes) return entries.map(([n, t]) => new DirEnt(encoding === 'buffer' ? enc.encode(n) : n, t));
    return entries.map(([n]) => (encoding === 'buffer' ? enc.encode(n) : n));
  }
  async mkdir(path, options) {
    const r = this._k.mkdir(path, !!options?.recursive);
    return options?.recursive ? r : undefined;
  }
  async rm(path, options) {
    this._k.rm(path, !!options?.recursive, !!options?.force);
  }
  async rename(oldPath, newPath) {
    this._k.rename(oldPath, newPath);
  }
  async stat(path) {
    const s = JSON.parse(this._k.stat(path));
    return { ...s, isFile: () => s.type === 'file', isDirectory: () => s.type === 'dir', isSymbolicLink: () => s.type === 'symlink' };
  }
  async exists(path) {
    return this._k.exists(path);
  }
  watch(path, options, listener) {
    if (typeof options === 'function') {
      listener = options;
      options = {};
    }
    const id = this._k.watch(path, !!options?.recursive);
    this._wc._watchers.set(id, (event, filename) => listener?.(event, filename));
    return {
      close: () => {
        this._k.unwatch(id);
        this._wc._watchers.delete(id);
      },
    };
  }
}

export class WebContainer {
  static _instance = null;
  static _booting = null;

  /**
   * Boot a container.
   * @param {object} [options]
   * @param {string} [options.workdirName='project'] name of /home/<workdirName>
   * @param {'require-corp'|'credentialless'|'none'} [options.coep]
   * @param {string|null} [options.proxyUrl] base URL of the owc-proxy (e.g. '/__owc'); auto-detected if undefined
   * @param {string} [options.npmRegistry] registry URL for npm (default: proxy mirror or registry.npmjs.org)
   * @param {string} [options.serviceWorkerUrl] URL of owc-sw.js
   * @param {string} [options.serviceWorkerScope='/'] scope to register the service worker with
   * @param {string} [options.runtimeUrl] URL of owc-runtime.js
   * @param {string} [options.wasmUrl] URL of owc_wasm_bg.wasm
   */
  static async boot(options = {}) {
    while (WebContainer._booting) await WebContainer._booting.catch(() => {});
    if (WebContainer._instance) throw new Error('Only a single WebContainer instance can be booted');
    const p = WebContainer._boot(options);
    WebContainer._booting = p;
    try {
      const wc = await p;
      WebContainer._instance = wc;
      return wc;
    } finally {
      WebContainer._booting = null;
    }
  }

  static async _boot(options) {
    if (typeof window === 'undefined') throw new Error('WebContainer.boot() must be called from a browser window');
    if (!globalThis.crossOriginIsolated) {
      throw new Error(
        'OpenWebContainer requires a cross-origin isolated page. Serve it with the headers\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp (or credentialless)',
      );
    }
    if (!('serviceWorker' in navigator)) throw new Error('OpenWebContainer requires Service Worker support');
    const base = import.meta.url;
    const swUrl = new URL(options.serviceWorkerUrl || './owc-sw.js', base);
    const runtimeUrl = new URL(options.runtimeUrl || './owc-runtime.js', base);
    const wasmUrl = new URL(options.wasmUrl || './owc_wasm_bg.wasm', base);

    const [reg, wasmModule, proxyUrl] = await Promise.all([
      registerServiceWorker(swUrl, options.serviceWorkerScope ?? '/'),
      WebAssembly.compileStreaming(fetch(wasmUrl)),
      options.proxyUrl !== undefined ? Promise.resolve(options.proxyUrl) : detectProxy(),
    ]);
    await initWasm({ module_or_path: wasmModule });
    const wc = new WebContainer(reg, wasmModule, runtimeUrl, proxyUrl, options);
    await wc._registerWithServiceWorker();
    return wc;
  }

  constructor(reg, wasmModule, runtimeUrl, proxyUrl, options) {
    this._reg = reg;
    this._wasm = wasmModule;
    this._runtimeUrl = runtimeUrl;
    this._cid = randomId();
    this._scopePath = new URL(reg.scope).pathname.replace(/\/$/, '');
    this._vmBase = `${this._scopePath}/__owc/vm/${this._cid}`;
    this._listeners = new Map();
    this._workers = new Map();
    this._sinks = new Map();
    this._exitWaiters = new Map();
    this._watchers = new Map();
    this._http = new Map();
    this._nextSink = 1;
    this._nextReq = 1;
    this._previewScript = null;
    this._tornDown = false;
    this._ports = new Set();
    this._readyTimers = new Map();
    const proxyAbs = proxyUrl ? new URL(proxyUrl, location.href).href.replace(/\/$/, '') : null;
    this._config = { cid: this._cid, vmBase: this._vmBase, origin: location.origin, proxyUrl: proxyAbs, relay: options.relay !== false };
    this.fs = new FileSystemAPI(this);
    this._kernel = new OwcKernel(this._hostImpl(), options.workdirName || 'project');
    this._ws = new WsBridge(this._kernel);
    const registry = options.npmRegistry || (proxyAbs ? `${proxyAbs}/npm` : 'https://registry.npmjs.org');
    this._kernel.setRegistry(registry.replace(/\/$/, ''), registry.startsWith('https://registry.npmjs.org') ? undefined : 'https://registry.npmjs.org', registry.startsWith('https://registry.npmjs.org') ? undefined : registry.replace(/\/$/, ''));
    if (options.env) for (const [k, v] of Object.entries(options.env)) this._kernel.setEnv(k, String(v));
    this._onSwMessage = (e) => this._handleSwMessage(e);
    navigator.serviceWorker.addEventListener('message', this._onSwMessage);
    navigator.serviceWorker.startMessages?.();
  }

  // ------------------------------------------------------------------ host

  _hostImpl() {
    return {
      spawnWorker: (pid, initJson) => this._spawnWorker(pid, JSON.parse(initJson)),
      terminateWorker: (pid) => {
        const w = this._workers.get(pid);
        if (w) {
          for (const t of w.threads.values()) t.worker.terminate();
          w.worker.terminate();
          this._workers.delete(pid);
        }
      },
      post: (pid, chan, msgJson, bin) => {
        const w = this._workers.get(pid);
        const e = chan ? w?.threads.get(chan) : w;
        if (!e) return;
        e.worker.postMessage({ t: 'k', msg: JSON.parse(msgJson), bin }, bin ? [bin.buffer] : []);
      },
      completeSyscall: (pid, chan, resp) => {
        const w = this._workers.get(pid);
        const e = chan ? w?.threads.get(chan) : w;
        if (e) this._respond(e, resp);
      },
      output: (sink, data) => this._sinks.get(sink)?.(data),
      event: (name, json) => {
        const data = JSON.parse(json);
        queueMicrotask(() => this._onKernelEvent(name, data));
      },
      httpHead: (req, status, headersJson) => this._http.get(req)?.postMessage({ t: 'head', status, headers: JSON.parse(headersJson), inject: this._previewScript }),
      httpChunk: (req, data) => this._http.get(req)?.postMessage({ t: 'chunk', data: data.buffer }, [data.buffer]),
      httpEnd: (req, error) => {
        const port = this._http.get(req);
        this._http.delete(req);
        port?.postMessage({ t: 'end', error });
      },
      sockData: (sock, data) => this._ws.data(sock, data),
      sockClosed: (sock) => queueMicrotask(() => this._ws.closed(sock)),
      fetch: async (url, method, headersJson, body) => {
        const headers = JSON.parse(headersJson);
        const r = await fetch(url, { method, headers, body: body || undefined });
        return { status: r.status, headers: JSON.stringify([...r.headers]), body: new Uint8Array(await r.arrayBuffer()) };
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
  }

  _spawnWorker(pid, init) {
    const label = (init.argv || []).slice(0, 3).join(' ').slice(0, 60);
    // worker_threads ids are allocated from a counter shared by all threads of the process.
    const config = { ...this._config, tids: new SharedArrayBuffer(4) };
    const entry = this._startWorker({ pid, chan: 0, init, config }, `owc ${pid}: ${label}`, { t: 'init', init }, []);
    entry.threads = new Map();
    this._workers.set(pid, entry);
  }

  /** Start a Web Worker running the runtime, as a process' main thread (chan 0) or a thread. */
  _startWorker(entry, name, msg, transfer) {
    const worker = new Worker(this._runtimeUrl, { type: 'module', name });
    const sab = new SharedArrayBuffer(16 + SAB_DATA_SIZE);
    Object.assign(entry, { worker, ctrl: new Int32Array(sab, 0, 4), data: new Uint8Array(sab, 16), pending: null });
    worker.onmessage = (e) => this._onWorkerMessage(entry, e.data);
    worker.onerror = (e) => {
      e.preventDefault?.();
      if (entry.chan) return this._threadGone(entry, 1, { name: 'Error', message: e.message || 'worker error' });
      const text = `owc: process ${entry.pid} crashed: ${e.message || 'worker error'}\n`;
      try {
        this._kernel.message(entry.pid, 0, encodeMsg('write', { fd: 2 }, enc.encode(text)));
      } catch {}
      this._kernel.workerDied(entry.pid, 1);
      this._emit('error', { message: text.trim() });
    };
    worker.postMessage({ ...msg, sab, wasm: this._wasm, config: entry.config }, transfer);
    return entry;
  }

  /** `new Worker()` in process `owner.pid` (from its main thread or one of its threads). */
  _spawnThread(owner, d) {
    const proc = this._workers.get(owner.pid);
    if (!proc) return;
    const spec = d.opts.spec;
    const what = spec.file || (spec.eval !== undefined ? '[worker eval]' : '[worker data:]');
    const name = `owc ${owner.pid}/${d.tid}: ${d.opts.name || what.split('/').pop()}`.slice(0, 80);
    const entry = { pid: owner.pid, chan: d.tid, init: proc.init, config: proc.config, owner, children: new Set() };
    proc.threads.set(d.tid, entry);
    owner.children?.add(entry);
    this._startWorker(entry, name, { t: 'init', init: proc.init, thread: { tid: d.tid, port: d.port, opts: d.opts } }, d.transfer || [d.port]);
  }

  /** A thread ended: tear down its own threads, and tell its Worker object if it did not. */
  _threadGone(entry, code, error) {
    const proc = this._workers.get(entry.pid);
    if (!proc || proc.threads.get(entry.chan) !== entry) return;
    proc.threads.delete(entry.chan);
    entry.owner.children?.delete(entry);
    entry.worker.terminate();
    this._kernel.threadExited(entry.pid, entry.chan);
    for (const c of [...entry.children]) this._threadGone(c, 1);
    if (code !== undefined) entry.owner.worker.postMessage({ t: 'thread', tid: entry.chan, ev: 'exit', code, error });
  }

  _onWorkerMessage(entry, d) {
    const pid = entry.pid;
    switch (d.t) {
      case 'sys': {
        const r = this._kernel.syscall(pid, entry.chan, d.req);
        if (r !== undefined) this._respond(entry, r);
        break;
      }
      case 'more':
        if (entry.pending) this._writeChunk(entry);
        break;
      case 'msg':
        this._kernel.message(pid, entry.chan, d.req);
        break;
      case 'spawnThread':
        this._spawnThread(entry, d);
        break;
      case 'terminateThread': {
        const t = this._workers.get(pid)?.threads.get(d.tid);
        if (t && t.owner === entry) this._threadGone(t, 1);
        break;
      }
      case 'threadExit':
        // The thread reports its exit over its port too (ordered after its messages) unless it closed
        // parentPort; give in-flight messages a moment to arrive before the host's notice.
        setTimeout(() => this._threadGone(entry, d.code), 20);
        break;
      case 'crash':
        if (entry.chan) {
          this._threadGone(entry, 1, { name: 'Error', message: d.message });
          break;
        }
        this._kernel.message(pid, 0, encodeMsg('write', { fd: 2 }, enc.encode(d.message + '\n')));
        this._kernel.workerDied(pid, 1);
        break;
    }
  }

  _respond(e, bytes) {
    e.pending = { bytes, off: 0 };
    this._writeChunk(e);
  }

  _writeChunk(e) {
    const p = e.pending;
    const n = Math.min(p.bytes.length - p.off, e.data.length);
    e.data.set(p.bytes.subarray(p.off, p.off + n));
    e.ctrl[1] = p.bytes.length;
    e.ctrl[2] = n;
    p.off += n;
    if (p.off >= p.bytes.length) e.pending = null;
    Atomics.store(e.ctrl, 0, 2);
    Atomics.notify(e.ctrl, 0);
  }

  _onKernelEvent(name, data) {
    if (this._tornDown) return;
    switch (name) {
      case 'exit': {
        const w = this._exitWaiters.get(data.pid);
        if (w) {
          this._exitWaiters.delete(data.pid);
          w(data.code);
        }
        break;
      }
      case 'port': {
        const url = this._previewUrl(data.port);
        if (data.type === 'open') {
          this._ports.add(data.port);
          this._emit('port', data.port, 'open', url);
          // Servers may probe a port by opening and closing it (Vite 8 checks every host this way
          // before listening): announce server-ready once the port has stayed open briefly.
          clearTimeout(this._readyTimers.get(data.port));
          this._readyTimers.set(
            data.port,
            setTimeout(() => {
              this._readyTimers.delete(data.port);
              if (this._ports.has(data.port)) this._emit('server-ready', data.port, url);
            }, SERVER_READY_DELAY),
          );
        } else {
          this._ports.delete(data.port);
          clearTimeout(this._readyTimers.get(data.port));
          this._readyTimers.delete(data.port);
          this._emit('port', data.port, 'close', url);
        }
        break;
      }
      case 'watch':
        this._watchers.get(data.id)?.(data.event, data.filename);
        break;
      case 'xdg-open':
        this._emit('xdg-open', data.text);
        break;
      default:
        this._emit(name, data);
    }
  }

  _previewUrl(port) {
    return `${location.origin}${this._scopePath}/__owc/p/${this._cid}-${port}/`;
  }

  async _registerWithServiceWorker() {
    const ctl = navigator.serviceWorker.controller;
    if (!ctl) throw new Error('OpenWebContainer: the service worker is not controlling this page; reload it');
    await new Promise((resolve) => {
      const ch = new MessageChannel();
      const t = setTimeout(resolve, 2000);
      ch.port1.onmessage = () => {
        clearTimeout(t);
        resolve();
      };
      ctl.postMessage({ type: 'owc-register', cid: this._cid }, [ch.port2]);
    });
  }

  _handleSwMessage(e) {
    const d = e.data;
    if (!d || d.cid !== this._cid || this._tornDown) return;
    const port = e.ports[0];
    if (d.type === 'owc-ping') {
      port?.postMessage({ ok: true });
    } else if (d.type === 'owc-module') {
      const r = this._kernel.serveModule(this._vmBase, d.kind, d.rest, d.query);
      port.postMessage({ status: r.status, contentType: r.contentType, body: r.body.buffer }, [r.body.buffer]);
    } else if (d.type === 'owc-ws') {
      this._ws.open(d, port);
    } else if (d.type === 'owc-http') {
      const id = this._nextReq++;
      this._http.set(id, port);
      port.onmessage = (ev) => {
        if (ev.data?.t === 'abort') this._kernel.httpAbort(id);
      };
      const body = d.body ? new Uint8Array(d.body) : new Uint8Array(0);
      this._kernel.httpRequest(id, d.port, d.method, d.path, JSON.stringify(d.headers), body);
    }
  }

  _emit(event, ...args) {
    for (const l of this._listeners.get(event) || []) {
      try {
        l(...args);
      } catch (e) {
        console.error(e);
      }
    }
  }

  // ------------------------------------------------------------------ public API

  /** Subscribe to `port`, `server-ready`, `error`, `xdg-open`. Returns an unsubscribe function. */
  on(event, listener) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(listener);
    return () => this._listeners.get(event)?.delete(listener);
  }

  /** Mount a FileSystemTree or a binary snapshot (from `export(path, {format: 'binary'})`). */
  async mount(snapshotOrTree, options = {}) {
    this._assertAlive();
    if (snapshotOrTree instanceof Uint8Array || snapshotOrTree instanceof ArrayBuffer) {
      this._kernel.mountSnapshot(new Uint8Array(snapshotOrTree), options.mountPoint);
    } else {
      this._kernel.mountTree(JSON.stringify(treeToInternal(snapshotOrTree)), options.mountPoint);
    }
  }

  /**
   * Spawn a process. `command` is resolved through PATH (node, npm, npx, jsh, coreutils,
   * node_modules/.bin when cwd has one via npx, ...).
   * @returns {Promise<WebContainerProcess>}
   */
  async spawn(command, args, options) {
    this._assertAlive();
    if (!Array.isArray(args)) {
      options = args;
      args = [];
    }
    options = options || {};
    const sink = this._nextSink++;
    const decoder = new TextDecoder();
    let controller;
    const output = new ReadableStream({
      start(c) {
        controller = c;
      },
    });
    let closed = false;
    this._sinks.set(sink, (data) => {
      if (options.output === false || closed) return;
      const s = decoder.decode(data, { stream: true });
      if (s) controller.enqueue(s);
    });
    let pid;
    try {
      pid = this._kernel.spawn(String(command), JSON.stringify(args.map(String)), JSON.stringify({ cwd: options.cwd, env: options.env, terminal: options.terminal || null }), sink);
    } catch (e) {
      this._sinks.delete(sink);
      if (e.code === 'ENOENT') {
        const msg = `jsh: command not found: ${command}\r\n`;
        controller.enqueue(msg);
        controller.close();
        return { pid: -1, output, input: new WritableStream(), exit: Promise.resolve(127), kill() {}, resize() {} };
      }
      throw e;
    }
    const exit = new Promise((resolve) => {
      this._exitWaiters.set(pid, (code) => {
        // flush any output emitted right before exit
        setTimeout(() => {
          const rest = decoder.decode();
          if (rest && !closed) controller.enqueue(rest);
          closed = true;
          try {
            controller.close();
          } catch {}
          this._sinks.delete(sink);
          resolve(code);
        }, 0);
      });
    });
    // After teardown the process is gone (and the kernel freed): its handle becomes a no-op.
    const kernel = () => (this._tornDown ? null : this._kernel);
    const input = new WritableStream({
      write(chunk) {
        kernel()?.input(pid, typeof chunk === 'string' ? enc.encode(chunk) : new Uint8Array(chunk));
      },
      close() {
        kernel()?.closeInput(pid);
      },
    });
    return {
      pid,
      output,
      input,
      exit,
      kill: (signal = 'SIGKILL') => kernel()?.kill(pid, signal),
      resize: ({ cols, rows }) => kernel()?.resize(pid, cols, rows),
    };
  }

  /** Export a directory as a FileSystemTree (`format: 'json'`) or a binary snapshot. */
  async export(path = '.', options = {}) {
    this._assertAlive();
    const format = options.format || 'json';
    if (format === 'binary') return this._kernel.exportSnapshot(path);
    if (format === 'zip') throw new Error("export format 'zip' is not supported yet");
    return treeToExternal(JSON.parse(this._kernel.exportTree(path, JSON.stringify(options.excludes || []))));
  }

  /** Inject a script into every HTML document served to previews. */
  async setPreviewScript(scriptSrc, options = {}) {
    const attrs = [options.type ? `type="${options.type}"` : '', options.defer ? 'defer' : '', options.async ? 'async' : ''].filter(Boolean).join(' ');
    this._previewScript = `<script ${attrs}>${scriptSrc}</script>`;
  }

  /** Preview URL for a port (whether or not something listens on it). */
  previewUrl(port) {
    return this._previewUrl(port);
  }

  get workdir() {
    this._assertAlive();
    return this._kernel.workdir();
  }

  get path() {
    return '/usr/local/bin:/usr/bin:/bin:/home/.npm-global/bin';
  }

  /** Debug info: processes and filesystem usage. */
  stats() {
    this._assertAlive();
    return { ...JSON.parse(this._kernel.stats()), processes: JSON.parse(this._kernel.processes()), proxy: this._config.proxyUrl };
  }

  teardown() {
    if (this._tornDown) throw new Error('WebContainer already torn down');
    this._tornDown = true;
    for (const [, w] of this._workers) {
      for (const t of w.threads.values()) t.worker.terminate();
      w.worker.terminate();
    }
    this._workers.clear();
    navigator.serviceWorker.removeEventListener('message', this._onSwMessage);
    for (const [, w] of this._exitWaiters) w(-1);
    this._exitWaiters.clear();
    // Nothing from this instance may reach the embedder after teardown (e.g. a pending
    // 'server-ready' for a port that was opened just before).
    for (const t of this._readyTimers.values()) clearTimeout(t);
    this._readyTimers.clear();
    this._ports.clear();
    this._watchers.clear();
    this._listeners.clear();
    // Release the kernel (VFS, processes): every boot creates a new one in the shared wasm
    // instance, so a page that tears down and boots again would otherwise keep each old one.
    try {
      this._kernel.free();
    } catch {}
    if (WebContainer._instance === this) WebContainer._instance = null;
  }

  _assertAlive() {
    if (this._tornDown) throw new Error('WebContainer has been torn down');
  }
}

async function registerServiceWorker(url, scope) {
  const reg = await navigator.serviceWorker.register(url, { scope, updateViaCache: 'none' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
      reg.active?.postMessage({ type: 'owc-claim' });
    });
  }
  return reg;
}

async function detectProxy() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 1500);
    const r = await fetch('/__owc/health', { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.name === 'owc-proxy' ? '/__owc' : null;
  } catch {
    return null;
  }
}

export default WebContainer;
