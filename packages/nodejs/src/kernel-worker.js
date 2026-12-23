// Kernel worker (owc-kernel.js): runs the Rust/WASM kernel off the host page's main thread.
//
// Everything that drives the kernel lives here: process workers (nested workers of this one),
// their syscall channels (SharedArrayBuffer + Atomics), host syscalls (TypeScript stripping,
// assets), Service Worker requests (ES modules, preview HTTP, WebSockets) and the public API's
// file system / process operations. CPU-heavy kernel work (npm installs, big untars, the module
// server) therefore never blocks the page's rendering or input.
//
// Page → kernel:   {t:'call', id, m, a}     API call; id 0 = no reply wanted
//                  {t:'sw', d}  + ports     a Service Worker request forwarded by the page
// Kernel → page:   {t:'ret', id, ok|err}    call result
//                  {t:'out', sink, data}    output of a process spawned through the API
//                  {t:'exit', sink, code}   that process exited
//                  {t:'ev', name, data}     kernel event (port, watch, xdg-open, error, …)

import initWasm, { OwcKernel } from '../wasm/owc_wasm.js';
import { CookieJar } from './cookies.js';
import { WsBridge } from './ws-bridge.js';
import { TypeScriptService, isTypeScriptPath, nodeModulesError } from './typescript.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const SAB_DATA_SIZE = 4 << 20;

function toBase64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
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

function encodeResp(obj, bin) {
  const json = enc.encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + json.length + (bin ? bin.length : 0));
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  if (bin) out.set(bin, 4 + json.length);
  return out;
}
const encodeMsg = (op, args, bin) => encodeResp({ op, ...args }, bin);

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Errors cross postMessage as plain objects; keep the Node-style fields (code, errno, path, …). */
function serializeError(e) {
  if (!e || typeof e !== 'object') return { message: String(e) };
  const out = { name: e.name, message: e.message ?? String(e) };
  for (const k of ['code', 'errno', 'syscall', 'path']) if (e[k] !== undefined) out[k] = e[k];
  return out;
}

const post = (msg, transfer = []) => self.postMessage(msg, transfer);

class KernelHost {
  /**
   * @param {object} o
   * @param {WebAssembly.Module} o.wasm
   * @param {string} o.runtimeUrl
   * @param {object} o.config      process config (cid, vmBase, origin, proxyUrl, relay, typescript)
   * @param {string} o.workdirName
   * @param {string} o.registry
   * @param {Record<string,string>} [o.env]
   * @param {string} o.sqliteWasmUrl
   * @param {false|{amaroUrl?: string}} [o.typescript]
   * @param {Array<{name: string, commands: Record<string,string>, assets: Record<string,string>, env?: Record<string,string>, files?: object}>} [o.languages]
   */
  constructor(o) {
    this._wasm = o.wasm;
    this._runtimeUrl = o.runtimeUrl;
    this._config = o.config;
    this._vmBase = o.config.vmBase;
    /** Asset name → URL. Fetched when a process first asks, once per container. */
    this._assetUrls = new Map([['sqlite3.wasm', o.sqliteWasmUrl]]);
    this._assets = new Map();
    this._workers = new Map();
    this._http = new Map(); // request id → { port, path, cookies: whether to use the jar }
    this._cookies = new CookieJar();
    this._nextReq = 1;
    this._previewScript = null;
    /** pid → sink of the processes spawned through the API (their exit is reported to the page). */
    this._apiProcs = new Map();
    this._kernel = new OwcKernel(this._hostImpl(), o.workdirName || 'project');
    const k = this._kernel;
    this._ts =
      o.typescript === false
        ? null
        : new TypeScriptService({
            workdir: () => k.workdir(),
            readFile: (p) => {
              try {
                return k.readFile(p);
              } catch {
                return null;
              }
            },
            proxyUrl: o.config.proxyUrl,
            amaroUrl: o.typescript?.amaroUrl,
          });
    this._ws = new WsBridge(k);
    const npmjs = o.registry.startsWith('https://registry.npmjs.org');
    k.setRegistry(o.registry.replace(/\/$/, ''), npmjs ? undefined : 'https://registry.npmjs.org', npmjs ? undefined : o.registry.replace(/\/$/, ''));
    if (o.env) for (const [key, v] of Object.entries(o.env)) k.setEnv(key, String(v));

    for (const lang of o.languages ?? []) this._installLanguage(lang);

    // The public API's operations (see WebContainer / FileSystemAPI in index.js).
    this.api = {
      workdir: () => k.workdir(),
      readFile: (p) => k.readFile(p),
      writeFile: (p, data) => k.writeFile(p, typeof data === 'string' ? enc.encode(data) : data, false),
      readdir: (p) => JSON.parse(k.readdir(p)),
      mkdir: (p, recursive) => k.mkdir(p, recursive),
      rm: (p, recursive, force) => k.rm(p, recursive, force),
      rename: (from, to) => k.rename(from, to),
      stat: (p) => JSON.parse(k.stat(p)),
      exists: (p) => k.exists(p),
      watch: (p, recursive) => k.watch(p, recursive),
      unwatch: (id) => k.unwatch(id),
      mountTree: (tree, mountPoint) => void k.mountTree(JSON.stringify(treeToInternal(tree)), mountPoint),
      mountSnapshot: (data, mountPoint) => void k.mountSnapshot(data, mountPoint),
      exportTree: (p, excludes) => treeToExternal(JSON.parse(k.exportTree(p, JSON.stringify(excludes)))),
      exportSnapshot: (p) => k.exportSnapshot(p),
      spawn: (command, args, opts, sink) => {
        const pid = k.spawn(command, JSON.stringify(args), JSON.stringify(opts), sink);
        this._apiProcs.set(pid, sink);
        return pid;
      },
      input: (pid, data) => k.input(pid, typeof data === 'string' ? enc.encode(data) : data),
      closeInput: (pid) => k.closeInput(pid),
      kill: (pid, signal) => k.kill(pid, signal),
      resize: (pid, cols, rows) => k.resize(pid, cols, rows),
      stats: () => ({ ...JSON.parse(k.stats()), processes: JSON.parse(k.processes()) }),
      setPreviewScript: (html) => void (this._previewScript = html),
    };
  }

  /**
   * Install a language package: each command becomes a small Node script on PATH that runs the
   * package's launcher. Nothing is downloaded until a command runs.
   */
  _installLanguage({ name, commands, assets, env, files }) {
    const k = this._kernel;
    for (const [asset, url] of Object.entries(assets)) this._assetUrls.set(`${name}/${asset}`, url);
    for (const [command, asset] of Object.entries(commands)) {
      const file = `/usr/local/bin/${command}`;
      k.writeFile(file, enc.encode(`#!/usr/bin/env node\nrequire('owc:host').runAsset(${JSON.stringify(`${name}/${asset}`)});\n`), false);
      k.chmod(file, 0o755);
    }
    if (files) k.mountTree(JSON.stringify(treeToInternal(files)), '/');
    for (const [key, v] of Object.entries(env ?? {})) k.setEnv(key, String(v));
  }

  _assetUrl(name) {
    const url = this._assetUrls.get(name);
    if (!url) throw { code: 'ENOENT', message: `unknown asset ${name}` };
    return url;
  }

  async _loadAsset(name) {
    const url = this._assetUrl(name);
    if (!this._assets.has(name)) {
      const p = fetch(url).then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
        // Assets named *.gz are stored compressed (static hosts limit file sizes). A server that
        // also declares Content-Encoding has already had them decompressed by the browser.
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (!/\.gz$/.test(new URL(url).pathname) || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
        return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      });
      this._assets.set(name, p);
      p.catch(() => this._assets.delete(name));
    }
    try {
      return await this._assets.get(name);
    } catch (e) {
      throw { code: 'ERR_OWC_ASSET_UNAVAILABLE', message: `could not load ${name}: ${e.message}` };
    }
  }

  /** Outbound HTTP for `fetchSync` (runtime/host.js): direct when CORS allows it, else the proxy. */
  async _outboundFetch({ url, method, headers }, body) {
    const init = { method, headers, body: body.length ? body.slice() : undefined, credentials: 'omit' };
    const proxy = this._config.proxyUrl;
    let r;
    let direct;
    // Only requests that are safe to repeat are tried directly first.
    if (!proxy || method === 'GET' || method === 'HEAD') {
      try {
        r = await fetch(url, init);
      } catch (e) {
        direct = e;
      }
    }
    if (!r && proxy) r = await fetch(`${proxy}/proxy?url=${encodeURIComponent(url)}`, init);
    if (!r) throw { code: 'ECONNREFUSED', message: `could not reach ${url}: ${direct.message}` };
    return { head: { status: r.status, statusText: r.statusText, url: direct || !r.url ? url : r.url, headers: [...r.headers] }, body: new Uint8Array(await r.arrayBuffer()) };
  }

  // ------------------------------------------------------------------ host (called by the kernel)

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
      // `data` is a fresh copy made by the wasm bindings, so its buffer can be transferred.
      output: (sink, data) => post({ t: 'out', sink, data }, [data.buffer]),
      event: (name, json) => {
        const data = JSON.parse(json);
        // Deferred: an event raised while an API call runs (an exit during spawn, a watch event
        // during writeFile) must not overtake that call's bookkeeping or its reply.
        queueMicrotask(() => this._onKernelEvent(name, data));
      },
      httpHead: (req, status, headersJson) => {
        const r = this._http.get(req);
        if (!r) return;
        const headers = JSON.parse(headersJson);
        if (r.cookies) for (const [k, v] of headers) if (k.toLowerCase() === 'set-cookie') this._cookies.store(v, r.path);
        r.port.postMessage({ t: 'head', status, headers, inject: this._previewScript });
      },
      httpChunk: (req, data) => this._http.get(req)?.port.postMessage({ t: 'chunk', data: data.buffer }, [data.buffer]),
      httpEnd: (req, error) => {
        const r = this._http.get(req);
        this._http.delete(req);
        r?.port.postMessage({ t: 'end', error });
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

  _onKernelEvent(name, data) {
    if (name === 'exit') {
      const sink = this._apiProcs.get(data.pid);
      if (sink === undefined) return;
      this._apiProcs.delete(data.pid);
      post({ t: 'exit', sink, code: data.code });
      return;
    }
    post({ t: 'ev', name, data });
  }

  // ------------------------------------------------------------------ process workers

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
      post({ t: 'ev', name: 'error', data: { message: text.trim() } });
    };
    worker.postMessage({ ...msg, sab, wasm: this._wasm, config: entry.config }, transfer);
    return entry;
  }

  /**
   * `new Worker()` in process `owner.pid` (from its main thread or one of its threads). Threads
   * are started here rather than nested inside the process' worker, so they boot even while
   * their parent is blocked in Atomics.wait.
   */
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
      case 'hostSys':
        this._hostSyscall(entry, d.req);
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

  /**
   * Synchronous syscalls served by the host rather than the kernel because they need async
   * work here (the worker stays blocked in Atomics.wait meanwhile). Same frame format as `sys`.
   */
  async _hostSyscall(entry, req) {
    const n = new DataView(req.buffer, req.byteOffset, req.byteLength).getUint32(0, true);
    const args = JSON.parse(dec.decode(req.subarray(4, 4 + n)));
    const bin = req.subarray(4 + n);
    let resp;
    try {
      switch (args.op) {
        case 'stripTypes': {
          if (!this._ts) throw { code: 'ERR_OWC_TYPESCRIPT_DISABLED', message: 'TypeScript support is disabled (boot option typescript: false)' };
          if (args.mode === 'transform') this._ts.esmMode = 'transform';
          const r = await this._ts.strip(dec.decode(bin), { filename: args.filename, mode: args.mode, sourceMap: args.sourceMap });
          resp = encodeResp({ ok: { map: r.map ?? null } }, enc.encode(r.code));
          break;
        }
        case 'loadAsset':
          resp = encodeResp({ ok: null }, await this._loadAsset(args.name));
          break;
        case 'assetUrl':
          resp = encodeResp({ ok: this._assetUrl(args.name) });
          break;
        case 'fetch': {
          const r = await this._outboundFetch(args, bin);
          resp = encodeResp({ ok: r.head }, r.body);
          break;
        }
        case 'tsMode':
          if (this._ts) this._ts.esmMode = args.mode;
          resp = encodeResp({ ok: null });
          break;
        default:
          throw { code: 'ENOSYS', message: `unknown host syscall ${args.op}` };
      }
    } catch (e) {
      resp = encodeResp({ err: { code: e?.code, message: e?.message ?? String(e), name: e?.name } });
    }
    this._respond(entry, resp);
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

  // ------------------------------------------------------------------ Service Worker requests

  /** A Service Worker message, forwarded by the page together with its reply port. */
  handleSwMessage(d, port) {
    if (d.type === 'owc-ping') {
      port?.postMessage({ ok: true });
    } else if (d.type === 'owc-module') {
      const reply = (r) => port.postMessage({ status: r.status, contentType: r.contentType, body: r.body.buffer }, [r.body.buffer]);
      const file = d.kind === 'fs' && this._ts ? safeDecode(d.rest) : null;
      if (file && isTypeScriptPath(file)) this._serveTypeScript(d, file).then(reply);
      else reply(this._kernel.serveModule(this._vmBase, d.kind, d.rest, d.query));
    } else if (d.type === 'owc-ws') {
      this._ws.open(d, port);
    } else if (d.type === 'owc-http') {
      const id = this._nextReq++;
      const cookies = d.credentials !== 'omit';
      this._http.set(id, { port, path: d.path, cookies });
      const cookie = cookies && this._cookies.header(d.path);
      if (cookie) d.headers.push(['cookie', cookie]);
      port.onmessage = (ev) => {
        if (ev.data?.t === 'abort') this._kernel.httpAbort(id);
      };
      const body = d.body ? new Uint8Array(d.body) : new Uint8Array(0);
      this._kernel.httpRequest(id, d.port, d.method, d.path, JSON.stringify(d.headers), body);
    }
  }

  /** Serve a `.ts`/`.mts`/`.cts` file to the Service Worker: strip the types, then let the kernel rewrite. */
  async _serveTypeScript(d, file) {
    const fail = (e) => {
      const body = enc.encode(`const e = new ${e.name === 'SyntaxError' ? 'SyntaxError' : 'Error'}(${JSON.stringify(e.message)}); e.code = ${JSON.stringify(e.code)}; throw e;\n`);
      return { status: 200, contentType: 'text/javascript; charset=utf-8', body };
    };
    let raw;
    try {
      raw = this._kernel.readFile(file);
    } catch {
      return this._kernel.serveModule(this._vmBase, d.kind, d.rest, d.query);
    }
    if (file.split('/').includes('node_modules')) return fail(nodeModulesError(file));
    try {
      const { code } = await this._ts.strip(dec.decode(raw), { filename: file, mode: this._ts.esmMode });
      return this._kernel.serveModuleSource(this._vmBase, d.rest, d.query, code);
    } catch (e) {
      return fail(e);
    }
  }
}

// ------------------------------------------------------------------ entry point

let wasmModule = null; // Promise<WebAssembly.Module>, started by 'load'
let host = null;

async function init(o) {
  if (!self.crossOriginIsolated) {
    throw new Error('the kernel worker is not cross-origin isolated: serve owc-kernel.js with the same Cross-Origin-Embedder-Policy header as the page');
  }
  const wasm = await (wasmModule ?? Promise.reject(new Error('kernel wasm was not loaded')));
  await initWasm({ module_or_path: wasm });
  host = new KernelHost({ ...o, wasm });
  return { workdir: host.api.workdir() };
}

function reply(id, ok, err) {
  if (!id) {
    if (err) console.error('owc kernel:', err);
    return;
  }
  if (err) return post({ t: 'ret', id, err: serializeError(err) });
  // Byte results (readFile, exportSnapshot) are fresh copies: move them instead of cloning.
  post({ t: 'ret', id, ok }, ok instanceof Uint8Array ? [ok.buffer] : []);
}

self.onmessage = (e) => {
  const d = e.data;
  if (d.t === 'load') {
    wasmModule = WebAssembly.compileStreaming(fetch(d.wasmUrl));
    wasmModule.catch(() => {}); // reported by init
  } else if (d.t === 'call') {
    let r;
    try {
      if (d.m === 'init') r = init(d.a[0]);
      else if (!host) throw new Error('kernel not initialised');
      else if (!Object.hasOwn(host.api, d.m)) throw new Error(`unknown kernel call ${d.m}`);
      else r = host.api[d.m](...d.a);
    } catch (err) {
      return reply(d.id, undefined, err);
    }
    if (r instanceof Promise) r.then((v) => reply(d.id, v), (err) => reply(d.id, undefined, err));
    else reply(d.id, r);
  } else if (d.t === 'sw') {
    host?.handleSwMessage(d.d, e.ports[0]);
  }
};
