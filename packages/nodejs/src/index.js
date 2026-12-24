// OpenWebContainer — public API (compatible with the @webcontainer/api surface).
//
//   const wc = await WebContainer.boot();
//   await wc.mount({ 'index.js': { file: { contents: 'console.log(1)' } } });
//   const p = await wc.spawn('node', ['index.js']);
//   p.output.pipeTo(new WritableStream({ write: (d) => console.log(d) }));
//   wc.on('server-ready', (port, url) => (iframe.src = url));
//
// The kernel runs in a dedicated worker (owc-kernel.js, see kernel-worker.js), so heavy kernel
// work never blocks the page. This file talks to it with postMessage: API calls are
// request/response messages, and Service Worker requests (which are always addressed to a
// window client) are forwarded to it together with their reply ports.

/** How long a newly opened port must stay open before `server-ready` fires (ms). */
const SERVER_READY_DELAY = 200;

function randomId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

/** Rebuild an error raised in the kernel worker, with its Node-style fields (code, errno, path, …). */
function deserializeError(e) {
  const err = new Error(e.message);
  if (e.name && e.name !== 'Error') err.name = e.name;
  for (const k of ['code', 'errno', 'syscall', 'path']) if (e[k] !== undefined) err[k] = e[k];
  return err;
}

/** A language package as plain data for the kernel worker, with absolute asset URLs. */
function serializeLanguage(lang) {
  if (!lang || typeof lang.name !== 'string' || !lang.commands || !lang.assets) {
    throw new TypeError('languages: expected language packages, e.g. [python()] from @openwebcontainer/python');
  }
  const assets = Object.fromEntries(Object.entries(lang.assets).map(([k, u]) => [k, new URL(u, location.href).href]));
  return { name: lang.name, commands: lang.commands, assets, env: lang.env, files: lang.files };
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
  _call(m, ...a) {
    return this._wc._call(m, a);
  }
  async readFile(path, encoding) {
    const data = await this._call('readFile', path);
    if (encoding === undefined || encoding === null || encoding === 'buffer') return data;
    return new TextDecoder(encoding === 'utf8' ? 'utf-8' : encoding).decode(data);
  }
  async writeFile(path, data, options) {
    void options; // strings are always written as UTF-8
    let bytes = typeof data === 'string' || data instanceof Uint8Array ? data : new Uint8Array(data);
    // Cloning a view clones its whole buffer: send only the viewed bytes.
    if (bytes instanceof Uint8Array && bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.slice();
    await this._call('writeFile', path, bytes);
  }
  async readdir(path, options) {
    const entries = await this._call('readdir', path);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const name = (n) => (encoding === 'buffer' ? new TextEncoder().encode(n) : n);
    if (options?.withFileTypes) return entries.map(([n, t]) => new DirEnt(name(n), t));
    return entries.map(([n]) => name(n));
  }
  async mkdir(path, options) {
    const r = await this._call('mkdir', path, !!options?.recursive);
    return options?.recursive ? r : undefined;
  }
  async rm(path, options) {
    await this._call('rm', path, !!options?.recursive, !!options?.force);
  }
  async rename(oldPath, newPath) {
    await this._call('rename', oldPath, newPath);
  }
  async stat(path) {
    const s = await this._call('stat', path);
    return { ...s, isFile: () => s.type === 'file', isDirectory: () => s.type === 'dir', isSymbolicLink: () => s.type === 'symlink' };
  }
  async exists(path) {
    return this._call('exists', path);
  }
  /**
   * The watcher is registered asynchronously in the kernel worker; it receives every change made
   * after this call (later API calls are ordered after it). If the path cannot be watched, the
   * error is reported on the console and the watcher stays silent.
   */
  watch(path, options, listener) {
    if (typeof options === 'function') {
      listener = options;
      options = {};
    }
    const wc = this._wc;
    let closed = false;
    const id = this._call('watch', path, !!options?.recursive).then(
      (id) => {
        if (closed) wc._send('unwatch', [id]);
        else wc._watchers.set(id, (event, filename) => listener?.(event, filename));
        return id;
      },
      (e) => {
        if (!wc._tornDown) console.error(`OpenWebContainer: fs.watch(${JSON.stringify(path)}) failed:`, e);
        return null;
      },
    );
    return {
      close: () => {
        if (closed) return;
        closed = true;
        id.then((i) => {
          if (i === null || !wc._watchers.delete(i)) return;
          wc._send('unwatch', [i]);
        });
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
   * @param {string} [options.kernelUrl] URL of owc-kernel.js (the kernel worker)
   * @param {string} [options.runtimeUrl] URL of owc-runtime.js
   * @param {string} [options.wasmUrl] URL of owc_wasm_bg.wasm
   * @param {string} [options.sqliteWasmUrl] URL of owc-sqlite3.wasm (node:sqlite), fetched on first use
   * @param {LanguagePackage[]} [options.languages] languages besides Node.js, e.g. `[python()]` from @openwebcontainer/python
   * @param {false|{amaroUrl?: string}} [options.typescript] TypeScript type stripping (Node 26 default); `false` disables it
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
    const url = (u, def) => new URL(u || def, base).href;
    const urls = {
      sw: url(options.serviceWorkerUrl, './owc-sw.js'),
      kernel: url(options.kernelUrl, './owc-kernel.js'),
      runtime: url(options.runtimeUrl, './owc-runtime.js'),
      wasm: url(options.wasmUrl, './owc_wasm_bg.wasm'),
      sqlite: url(options.sqliteWasmUrl, './owc-sqlite3.wasm'),
    };

    // The kernel worker starts compiling the wasm right away, while the Service Worker registers.
    const kw = new Worker(urls.kernel, { type: 'module', name: 'owc kernel' });
    // Until the container takes over the worker's error handler: a failure to load the script.
    let kernelFailed;
    const failed = new Promise((_, reject) => (kernelFailed = reject));
    failed.catch(() => {});
    kw.onerror = (e) => {
      e.preventDefault?.();
      kernelFailed(new Error(`OpenWebContainer: could not start the kernel worker ${urls.kernel}${e.message ? `: ${e.message}` : ''}`));
    };
    kw.postMessage({ t: 'load', wasmUrl: urls.wasm });
    let wc;
    try {
      const [reg, proxyUrl] = await Promise.race([
        Promise.all([
          registerServiceWorker(urls.sw, options.serviceWorkerScope ?? '/'),
          options.proxyUrl !== undefined ? Promise.resolve(options.proxyUrl) : detectProxy(),
        ]),
        failed,
      ]);
      wc = new WebContainer(reg, kw, urls, proxyUrl, options);
      await wc._ready;
      await wc._registerWithServiceWorker();
    } catch (e) {
      if (wc) wc._dispose();
      else kw.terminate();
      throw e;
    }
    return wc;
  }

  constructor(reg, kernelWorker, urls, proxyUrl, options) {
    this._reg = reg;
    this._kw = kernelWorker;
    this._cid = randomId();
    this._scopePath = new URL(reg.scope).pathname.replace(/\/$/, '');
    this._listeners = new Map();
    this._sinks = new Map(); // sink → { data(bytes), exit(code) }
    this._watchers = new Map();
    this._calls = new Map(); // id → { resolve, reject }
    this._nextCall = 1;
    this._nextSink = 1;
    this._tornDown = false;
    this._ports = new Set();
    this._readyTimers = new Map();
    this._workdir = null;
    const proxyAbs = proxyUrl ? new URL(proxyUrl, location.href).href.replace(/\/$/, '') : null;
    this._proxyUrl = proxyAbs;
    this.fs = new FileSystemAPI(this);

    kernelWorker.onmessage = (e) => this._onKernelMessage(e.data);
    kernelWorker.onerror = (e) => {
      // A script/module load failure, or an exception that escaped the kernel worker.
      e.preventDefault?.();
      const message = `OpenWebContainer: kernel worker error: ${e.message || `could not start ${urls.kernel}`}`;
      if (this._workdir === null) this._failCalls(new Error(message));
      else this._emit('error', { message });
    };

    const registry = (options.npmRegistry || (proxyAbs ? `${proxyAbs}/npm` : 'https://registry.npmjs.org')).replace(/\/$/, '');
    this._ready = this._call('init', [
      {
        runtimeUrl: urls.runtime,
        sqliteWasmUrl: urls.sqlite,
        languages: (options.languages ?? []).map(serializeLanguage),
        workdirName: options.workdirName || 'project',
        registry,
        env: options.env ? Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, String(v)])) : undefined,
        typescript: options.typescript === false ? false : { amaroUrl: options.typescript?.amaroUrl },
        // Passed to every process worker.
        config: {
          cid: this._cid,
          vmBase: `${this._scopePath}/__owc/vm/${this._cid}`,
          origin: location.origin,
          proxyUrl: proxyAbs,
          relay: options.relay !== false,
          typescript: options.typescript !== false,
        },
      },
    ]).then((r) => {
      this._workdir = r.workdir;
      this._onSwMessage = (e) => this._handleSwMessage(e);
      navigator.serviceWorker.addEventListener('message', this._onSwMessage);
      navigator.serviceWorker.startMessages?.();
    });
  }

  // ------------------------------------------------------------------ kernel worker channel

  /** Call a kernel operation; resolves with its result. */
  _call(m, a = [], transfer = []) {
    this._assertAlive();
    const id = this._nextCall++;
    return new Promise((resolve, reject) => {
      this._calls.set(id, { resolve, reject });
      this._kw.postMessage({ t: 'call', id, m, a }, transfer);
    });
  }

  /** Fire-and-forget kernel operation (still ordered with every other call). */
  _send(m, a = [], transfer = []) {
    if (!this._tornDown) this._kw.postMessage({ t: 'call', id: 0, m, a }, transfer);
  }

  _failCalls(err) {
    for (const c of this._calls.values()) c.reject(err);
    this._calls.clear();
  }

  _onKernelMessage(d) {
    if (this._tornDown) return;
    switch (d.t) {
      case 'ret': {
        const c = this._calls.get(d.id);
        if (!c) return;
        this._calls.delete(d.id);
        if (d.err) c.reject(deserializeError(d.err));
        else c.resolve(d.ok);
        break;
      }
      case 'out':
        this._sinks.get(d.sink)?.data(d.data);
        break;
      case 'exit':
        this._sinks.get(d.sink)?.exit(d.code);
        break;
      case 'ev':
        this._onKernelEvent(d.name, d.data);
        break;
    }
  }

  _onKernelEvent(name, data) {
    switch (name) {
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

  /** Service Worker requests (modules, previews, WebSockets) are served by the kernel worker. */
  _handleSwMessage(e) {
    const d = e.data;
    if (!d || d.cid !== this._cid || this._tornDown) return;
    const transfer = [...e.ports];
    if (d.body instanceof ArrayBuffer) transfer.push(d.body);
    this._kw.postMessage({ t: 'sw', d }, transfer);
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
      await this._call('mountSnapshot', [new Uint8Array(snapshotOrTree), options.mountPoint]);
    } else {
      await this._call('mountTree', [snapshotOrTree, options.mountPoint]);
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
    let resolveExit;
    const exit = new Promise((r) => (resolveExit = r));
    // Registered before the spawn call, so no output can arrive unclaimed.
    this._sinks.set(sink, {
      data: (data) => {
        if (options.output === false || closed) return;
        const s = decoder.decode(data, { stream: true });
        if (s) controller.enqueue(s);
      },
      exit: (code) => {
        // flush any output emitted right before exit
        setTimeout(() => {
          const rest = decoder.decode();
          if (rest && !closed) controller.enqueue(rest);
          closed = true;
          try {
            controller.close();
          } catch {}
          this._sinks.delete(sink);
          resolveExit(code);
        }, 0);
      },
    });
    let pid;
    try {
      pid = await this._call('spawn', [String(command), args.map(String), { cwd: options.cwd, env: options.env, terminal: options.terminal || null }, sink]);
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
    // After teardown the process is gone: its handle becomes a no-op.
    const send = (m, ...a) => this._send(m, a);
    const input = new WritableStream({
      write(chunk) {
        send('input', pid, typeof chunk === 'string' ? chunk : new Uint8Array(chunk));
      },
      close() {
        send('closeInput', pid);
      },
    });
    return {
      pid,
      output,
      input,
      exit,
      kill: (signal = 'SIGKILL') => send('kill', pid, signal),
      resize: ({ cols, rows }) => send('resize', pid, cols, rows),
    };
  }

  /** Export a directory as a FileSystemTree (`format: 'json'`) or a binary snapshot. */
  async export(path = '.', options = {}) {
    this._assertAlive();
    const format = options.format || 'json';
    if (format === 'binary') return this._call('exportSnapshot', [path]);
    if (format === 'zip') throw new Error("export format 'zip' is not supported yet");
    return this._call('exportTree', [path, options.excludes || []]);
  }

  /** Inject a script into every HTML document served to previews. */
  async setPreviewScript(scriptSrc, options = {}) {
    const attrs = [options.type ? `type="${options.type}"` : '', options.defer ? 'defer' : '', options.async ? 'async' : ''].filter(Boolean).join(' ');
    await this._call('setPreviewScript', [`<script ${attrs}>${scriptSrc}</script>`]);
  }

  /** Preview URL for a port (whether or not something listens on it). */
  previewUrl(port) {
    return this._previewUrl(port);
  }

  get workdir() {
    this._assertAlive();
    return this._workdir;
  }

  get path() {
    return '/usr/local/bin:/usr/bin:/bin:/home/.npm-global/bin';
  }

  /** Debug info: processes and filesystem usage. */
  async stats() {
    return { ...(await this._call('stats')), proxy: this._proxyUrl };
  }

  teardown() {
    if (this._tornDown) throw new Error('WebContainer already torn down');
    this._dispose();
    for (const s of this._sinks.values()) s.exit(-1);
    // Nothing from this instance may reach the embedder after teardown (e.g. a pending
    // 'server-ready' for a port that was opened just before).
    for (const t of this._readyTimers.values()) clearTimeout(t);
    this._readyTimers.clear();
    this._ports.clear();
    this._watchers.clear();
    this._listeners.clear();
    if (WebContainer._instance === this) WebContainer._instance = null;
  }

  /**
   * Stop the kernel worker. Terminating it releases the kernel (VFS, processes) and ends every
   * process worker and thread, which are its nested workers.
   */
  _dispose() {
    this._tornDown = true;
    this._kw.terminate();
    if (this._onSwMessage) navigator.serviceWorker.removeEventListener('message', this._onSwMessage);
    this._failCalls(new Error('WebContainer has been torn down'));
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
