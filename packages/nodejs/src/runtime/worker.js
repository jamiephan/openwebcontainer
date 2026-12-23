// Process worker entry point: boots a Node.js-compatible environment inside a module
// Web Worker and runs the program described by the kernel's init message.
// First: engine built-ins that later modules rely on (Symbol.dispose, ...). Imported by name
// because the package is "sideEffects": false (a bare import would be tree-shaken away).
import { polyfillsInstalled } from './polyfills.js';
import { initSync } from '../../wasm/owc_wasm.js';
import * as wasm from '../../wasm/owc_wasm.js';
import { rt, setupChannel, dispatch, sys, sysRaw, hostSysRaw, scheduleExitCheck, track, textDecoder, post } from './rt.js';
import process, { configureProcess, setArgv, cleanStack, NODE_VERSION } from './process-core.js';
import { setupStdio } from './stdio.js';
import { installIpc } from './ipc.js';
import { installAsyncContext } from './async-context.js';
import * as timers from './timers.js';
import Module, { installEsmBridge, runMainCjs, runMainEsm, evalCjs, typeScriptOwnedByHook } from './loader.js';
import { stripSource } from './typescript.js';
import { builtinExportNames, getBuiltin } from './builtins.js';
import { Buffer } from '../node/buffer.js';
import util from '../node/util.js';
import { Console, setupClusterWorker } from '../node/misc.js';
import http, { externalFetch } from '../node/http.js';
import { isLocalHost, isHostService } from '../node/net.js';
import { Readable } from '../node/stream.js';
import worker_threads, { CTL, initThread, onThreadEvent } from '../node/worker_threads.js';
import { installWebGlobals } from './web-globals.js';

/** Set by --localstorage-file (read lazily by the localStorage getter). */
const webGlobalOpts = { localStorageFile: null };

const nativeAddEventListener = globalThis.addEventListener.bind(globalThis);

let booted = false;
const pendingMessages = [];

// Host messages arrive through a listener, not `onmessage`: programs running in worker_threads
// (emnapi, for one) assign globalThis.onmessage for their own use.
nativeAddEventListener('message', (e) => {
  const d = e.data;
  if (d.t === 'thread') {
    onThreadEvent(d);
  } else if (d.t === 'init') {
    boot(d).catch((err) => {
      try {
        process._fatal(err);
      } catch {
        post({ t: 'crash', message: String(err?.stack || err) });
      }
    });
  } else if (d.t === 'k') {
    if (!booted) pendingMessages.push(d);
    else dispatch(d.msg, d.bin);
  }
});

function hideWorkerGlobals() {
  const hide = ['importScripts', 'WorkerGlobalScope', 'DedicatedWorkerGlobalScope', 'WorkerNavigator', 'WorkerLocation', 'self', 'location', 'postMessage', 'onmessage', 'onmessageerror', 'close', 'name'];
  for (const k of hide) {
    try {
      Object.defineProperty(globalThis, k, { value: undefined, writable: true, configurable: true, enumerable: false });
    } catch {}
  }
}

function installGlobals() {
  if (!polyfillsInstalled) throw new Error('owc: runtime polyfills missing');
  globalThis.__owc_nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  globalThis.__owc_nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  globalThis.__owc_nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.__owc_nativeConsole = globalThis.console;
  globalThis.__owc_Module = Module;
  globalThis.__owc_inspect = (v, o) => util.inspect(v, o);
  const g = globalThis;
  g.global = g;
  g.process = process;
  g.Buffer = Buffer;
  g.setTimeout = timers.setTimeout;
  g.setInterval = timers.setInterval;
  g.setImmediate = timers.setImmediate;
  g.clearTimeout = timers.clearTimeout;
  g.clearInterval = timers.clearInterval;
  g.clearImmediate = timers.clearImmediate;
  g.console = new Console({ stdout: process.stdout, stderr: process.stderr });
  g.console.Console = Console;
  g.require = undefined;
  try {
    Object.defineProperty(g, 'navigator', {
      value: { hardwareConcurrency: navigator.hardwareConcurrency || 4, language: 'en-US', languages: ['en-US'], platform: 'Linux x86_64', userAgent: `Node.js/${NODE_VERSION.slice(1, 3)}`, locks: worker_threads.locks },
      configurable: true,
      writable: true,
    });
  } catch {}
  g.fetch = owcFetch;
  installWebGlobals(g, webGlobalOpts);
  // process.loadEnvFile([path]) (Node 21.7+): like --env-file; existing variables win.
  process.loadEnvFile = function loadEnvFile(path = './.env') {
    const p = String(path instanceof URL ? decodeURIComponent(path.pathname) : path);
    const abs = p.startsWith('/') ? p : (process.cwd() === '/' ? '' : process.cwd()) + '/' + p.replace(/^\.\//, '');
    const text = textDecoder.decode(sysRaw('readFile', { path: abs }).bin);
    for (const [k, v] of Object.entries(util.parseEnv(text))) if (!(k in process.env)) process.env[k] = v;
  };
  // keep the process alive while WebAssembly compiles/instantiates
  for (const k of ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming']) {
    const orig = WebAssembly[k];
    if (orig) WebAssembly[k] = (...a) => track(orig.apply(WebAssembly, a));
  }
  // ...and while response bodies / web streams are being read (Node keeps the socket ref'd)
  for (const C of [Response, Request, Blob]) {
    for (const m of ['text', 'json', 'arrayBuffer', 'blob', 'formData', 'bytes']) {
      const orig = C.prototype[m];
      if (orig) C.prototype[m] = function (...a) {
        return track(orig.apply(this, a));
      };
    }
  }
  const origRead = ReadableStreamDefaultReader.prototype.read;
  ReadableStreamDefaultReader.prototype.read = function (...a) {
    return track(origRead.apply(this, a));
  };
  Error.stackTraceLimit = 10;
  const origPrepare = Error.prepareStackTrace;
  Error.prepareStackTrace = function (err, frames) {
    if (origPrepare) return origPrepare(err, frames);
    let head;
    try {
      head = Error.prototype.toString.call(err);
    } catch {
      head = 'Error';
    }
    return cleanStack(head + frames.map((f) => '\n    at ' + f.toString()).join(''));
  };
}

async function owcFetch(input, init) {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const service = isHostService(url.protocol, url.hostname, url.port, url.pathname);
  if (!service && isLocalHost(url.hostname) && (url.protocol === 'http:' || url.protocol === 'https:')) return track(virtualFetch(req, init));
  if (url.origin === rt.config.origin || url.protocol === 'data:' || url.protocol === 'blob:') return track(globalThis.__owc_nativeFetch(req));
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer();
  return track(externalFetch(req.url, { method: req.method, headers: req.headers, body, signal: init?.signal, redirect: req.redirect }));
}

async function virtualFetch(req, init, redirects = 0) {
  const url = new URL(req.url);
  const body = ['GET', 'HEAD'].includes(req.method) ? null : Buffer.from(await req.arrayBuffer());
  const headers = {};
  req.headers.forEach((v, k) => (headers[k] = v));
  if (body) headers['content-length'] = String(body.length);
  const res = await new Promise((resolve, reject) => {
    const r = http.request({ hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search, method: req.method, headers }, resolve);
    r.on('error', (e) => reject(Object.assign(new TypeError('fetch failed'), { cause: e })));
    if (init?.signal) init.signal.addEventListener('abort', () => r.destroy(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true });
    r.end(body || undefined);
  });
  if ([301, 302, 303, 307, 308].includes(res.statusCode) && req.redirect !== 'manual' && res.headers.location && redirects < 20) {
    res.resume();
    if (req.redirect === 'error') throw new TypeError('fetch failed: redirect');
    const next = new URL(res.headers.location, url);
    const method = res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && req.method === 'POST') ? 'GET' : req.method;
    return virtualFetch(new Request(next, { method, headers: req.headers, body: method === 'GET' ? undefined : body }), init, redirects + 1);
  }
  const h = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    try {
      h.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
    } catch {}
  }
  const nullBody = req.method === 'HEAD' || [101, 204, 205, 304].includes(res.statusCode);
  let stream = null;
  if (!nullBody) {
    stream = new ReadableStream({
      start(c) {
        res.on('data', (d) => c.enqueue(new Uint8Array(d)));
        res.on('end', () => c.close());
        res.on('error', (e) => c.error(e));
      },
      cancel() {
        res.destroy();
      },
    });
  } else res.resume();
  const status = res.statusCode < 200 ? 200 : res.statusCode;
  const response = new Response(stream, { status, statusText: res.statusMessage, headers: h });
  Object.defineProperty(response, 'url', { value: req.url });
  return response;
}

function installErrorHandlers() {
  nativeAddEventListener('error', (ev) => {
    ev.preventDefault();
    process._fatal(ev.error ?? new Error(ev.message));
  });
  nativeAddEventListener('unhandledrejection', (ev) => {
    ev.preventDefault();
    const reason = ev.reason;
    if (process.listenerCount('unhandledRejection') > 0) {
      process.emit('unhandledRejection', reason, ev.promise);
      return;
    }
    if (reason instanceof Error) return process._fatal(reason);
    const e = new Error(
      `This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${util.inspect(reason)}".`,
    );
    e.name = 'UnhandledPromiseRejection';
    e.code = 'ERR_UNHANDLED_REJECTION';
    process._fatal(e);
  });
}

function loadEnvFile(file, ifExists = false) {
  if (ifExists && !sys('exists', { path: file.startsWith('/') ? file : process.cwd() + '/' + file })) return;
  try {
    const text = textDecoder.decode(sysRaw('readFile', { path: file.startsWith('/') ? file : process.cwd() + '/' + file }).bin);
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)?\s*$/.exec(line);
      if (!m) continue;
      let v = (m[2] || '').trim();
      if (/^(['"`]).*\1$/.test(v)) v = v.slice(1, -1).replace(/\\n/g, '\n');
      else v = v.replace(/\s+#.*$/, '');
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch {
    process._writeStderr(`node: ${file}: not found\n`);
    process.reallyExit(9);
  }
}

const OPTS_WITH_VALUE = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type', '-C', '--conditions', '--env-file', '--env-file-if-exists', '--localstorage-file', '--title', '--stack-size', '--max-old-space-size', '--inspect-port', '--watch-path', '--test-reporter', '--test-name-pattern', '--redirect-warnings', '--experimental-default-type']);

/** Split NODE_OPTIONS like Node: whitespace-separated, double quotes group, backslash escapes. */
function splitNodeOptions(str) {
  const out = [];
  let cur = '';
  let quoted = false;
  let has = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '\\' && quoted && i + 1 < str.length) {
      cur += str[++i];
    } else if (c === '"') {
      quoted = !quoted;
      has = true;
    } else if (!quoted && /\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

function tsEvalMode() {
  return process.features.typescript === 'transform' ? 'transform' : 'strip';
}

/**
 * `node -e`: like Node 23.6+, code that is not valid JavaScript is retried as TypeScript
 * (`--input-type=commonjs-typescript` strips unconditionally).
 */
function evalWithTypeScriptFallback(code, inputType) {
  if (inputType === 'commonjs-typescript') return evalCjs(stripSource(code, tsEvalMode()));
  try {
    return evalCjs(code);
  } catch (e) {
    if (!(e instanceof SyntaxError) || !process.features.typescript || inputType === 'commonjs') throw e;
    let stripped;
    try {
      stripped = stripSource(code, tsEvalMode());
    } catch {
      throw e;
    }
    if (stripped === code) throw e;
    return evalCjs(stripped);
  }
}

function parseArgv(argv) {
  let i = 1;
  const o = { evalCode: null, print: false, requires: [], imports: [], inputType: null, version: false, help: false, check: false, test: false, interactive: false };
  for (; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') {
      i++;
      break;
    }
    if (!a.startsWith('-') || a === '-') break;
    let val;
    if (a.includes('=') && a.startsWith('--')) {
      [a, val] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
    } else if (OPTS_WITH_VALUE.has(a)) {
      val = argv[++i];
    }
    switch (a) {
      case '-e':
      case '--eval':
        o.evalCode = val;
        break;
      case '-p':
      case '--print':
        o.evalCode = val;
        o.print = true;
        break;
      case '-pe':
        o.evalCode = argv[++i];
        o.print = true;
        break;
      case '-r':
      case '--require':
        o.requires.push(val);
        break;
      case '--import':
        o.imports.push(val);
        break;
      case '--input-type':
        o.inputType = val;
        break;
      // TypeScript (Node 26: type stripping on by default)
      case '--experimental-strip-types':
        if (process.features.typescript === false) process.features.typescript = 'strip';
        break;
      case '--no-experimental-strip-types':
        process.features.typescript = false;
        break;
      case '--experimental-transform-types':
        process.features.typescript = 'transform';
        break;
      case '--env-file':
        loadEnvFile(val);
        break;
      case '--env-file-if-exists':
        loadEnvFile(val, true);
        break;
      case '--localstorage-file':
        webGlobalOpts.localStorageFile = val;
        break;
      case '-v':
      case '--version':
        o.version = true;
        break;
      case '-h':
      case '--help':
        o.help = true;
        break;
      case '-c':
      case '--check':
        o.check = true;
        break;
      case '--test':
        o.test = true;
        break;
      case '-i':
      case '--interactive':
        o.interactive = true;
        break;
      case '--no-warnings':
        process.noDeprecation = true;
        break;
      case '--title':
        process.title = val;
        break;
      default:
        break;
    }
  }
  o.script = argv[i];
  o.scriptArgs = argv.slice(i + 1);
  o.execArgv = argv.slice(1, Math.min(i, argv.length)).filter((x) => x !== '--');
  return o;
}

// Node's default `--test` patterns (TypeScript ones too, since types are stripped by default).
const TEST_EXT = '{cjs,mjs,js,cts,mts,ts}';
const TEST_PATTERNS = [`**/*.test.${TEST_EXT}`, `**/*-test.${TEST_EXT}`, `**/*_test.${TEST_EXT}`, `**/test-*.${TEST_EXT}`, `**/test.${TEST_EXT}`, `**/test/**/*.${TEST_EXT}`];

/**
 * `node --test [files or globs]`: runs the matching test files and prints one report. Node runs
 * each file in a subprocess by default; here they all load into this process first, as with
 * `--test-isolation=none`, and node:test reports once every file has registered its tests.
 */
async function runTests(args, execArgv) {
  const fs = getBuiltin('fs');
  const glob = (pattern) => fs.globSync(pattern, { exclude: ['**/node_modules'] });
  const files = new Set();
  for (const pattern of args.length ? args : TEST_PATTERNS) {
    if (/[*?[{]/.test(pattern)) for (const f of glob(pattern)) files.add(f);
    else if (fs.existsSync(pattern)) files.add(pattern);
    else {
      process._writeStderr(`Could not find '${pattern.startsWith('/') ? pattern : process.cwd() + '/' + pattern}'\n`);
      return process.reallyExit(1);
    }
  }
  setArgv(['/usr/local/bin/node'], execArgv);
  const release = getBuiltin('test')._owcHold();
  try {
    for (const file of [...files].sort()) {
      const main = resolveMain(file);
      if (main.format === 'module' && !typeScriptOwnedByHook(main.path)) await runMainEsm(main.path);
      else runMainCjs(main.path);
    }
  } finally {
    release();
  }
  scheduleExitCheck();
}

function resolveMain(script) {
  const abs = script.startsWith('/') ? script : (process.cwd() === '/' ? '' : process.cwd()) + '/' + script;
  const r = sys('resolve', { spec: abs, from: process.cwd(), mode: 'require' });
  const { value } = sysRaw('loadCjs', { path: r.path });
  return { path: value.path, format: value.format };
}

function mainNotFound(script) {
  const abs = script.startsWith('/') ? script : (process.cwd() === '/' ? '' : process.cwd()) + '/' + script;
  const e = new Error(`Cannot find module '${abs}'`);
  e.code = 'MODULE_NOT_FOUND';
  e.requireStack = [];
  process._writeStderr(`node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\n${e.stack.split('\n')[0]}\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)\n    at node:internal/main/run_main_module:28:49 {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n\nNode.js ${NODE_VERSION}\n`);
  process.reallyExit(1);
}

function startRepl() {
  const readline = getBuiltin('readline');
  process.stdout.write(`Welcome to Node.js ${NODE_VERSION} (OpenWebContainer).\nType ".help" for more information.\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ', terminal: !!process.stdin.isTTY });
  let buffer = '';
  globalThis.__owc_repl = { start: () => rl };
  const show = (v) => process.stdout.write(util.inspect(v, { colors: !!process.stdout.isTTY }) + '\n');
  rl.on('line', async (line) => {
    if (!buffer) {
      const cmd = line.trim();
      if (cmd === '.exit') return process.exit(0);
      if (cmd === '.help') {
        process.stdout.write('.exit     Exit the REPL\n.help     Print this help message\n.clear    Reset the input buffer\n');
        return rl.prompt();
      }
      if (cmd === '.clear') {
        buffer = '';
        return rl.prompt();
      }
    }
    const code = buffer + line;
    try {
      let result;
      if (/\bawait\b/.test(code)) {
        result = await (0, eval)(`(async () => { return (${code.replace(/;\s*$/, '')}) })()`).catch(async (e) => {
          if (e instanceof SyntaxError) return (0, eval)(`(async () => { ${code} })()`);
          throw e;
        });
      } else {
        try {
          result = (0, eval)(`(${code})`);
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e;
          result = (0, eval)(code);
        }
      }
      buffer = '';
      globalThis._ = result;
      show(result);
    } catch (e) {
      if (e instanceof SyntaxError && /Unexpected end of input|missing \) after|Unterminated template/.test(e.message)) {
        buffer = code + '\n';
        rl.setPrompt('... ');
        return rl.prompt();
      }
      buffer = '';
      process.stderr.write('Uncaught ' + (e && e.stack ? cleanStack(String(e.stack)) : util.inspect(e)) + '\n');
    }
    rl.setPrompt('> ');
    rl.prompt();
  });
  rl.on('SIGINT', () => {
    if (buffer) {
      buffer = '';
      process.stdout.write('\n');
      rl.setPrompt('> ');
      rl.prompt();
    } else {
      process.stdout.write('\n(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n');
      rl.prompt();
      rl.once('SIGINT', () => process.exit(0));
    }
  });
  rl.on('close', () => process.exit(0));
  rl.prompt();
}

/**
 * worker_threads thread: shares the process' kernel state, but has its own env copy, argv, stdio
 * routing and lifecycle (process.exit() ends only the thread, errors go to the parent's Worker).
 */
function setupThread(d) {
  const { tid, port, opts } = d.thread;
  const ctl = (ev, extra) => {
    try {
      port.postMessage({ [CTL]: opts.token, ev, ...extra });
    } catch {
      if (extra && extra.error) port.postMessage({ [CTL]: opts.token, ev, error: { name: extra.error?.name, message: String(extra.error?.message ?? extra.error), stack: extra.error?.stack } });
    }
  };
  rt.thread = {
    tid,
    port,
    workerData: opts.workerData,
    resourceLimits: opts.resourceLimits,
    name: opts.name ?? '',
    ctl,
    exit(code) {
      ctl('exit', { code });
      post({ t: 'threadExit', code });
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
    fail(err) {
      ctl('error', { error: err });
      rt.thread.exit(1);
    },
  };
  initThread(opts);
  const sinks = {};
  if (opts.stdout) sinks[1] = (bytes) => ctl('stdout', { chunk: bytes });
  if (opts.stderr) sinks[2] = (bytes) => ctl('stderr', { chunk: bytes });
  rt.stdioSink = sinks;
  // Threads never read the process' stdin: it is empty, or fed by the parent's worker.stdin.
  const stdin = new Readable({ read() {} });
  if (opts.stdinPort) {
    opts.stdinPort.onmessage = (e) => (e.data.end ? stdin.push(null) : stdin.push(Buffer.from(e.data.chunk)));
    opts.stdinPort.unref();
  } else stdin.push(null);
  rt.thread.stdin = stdin;
  return { ...d.init, env: opts.env, cwd: opts.cwd, isTTY: [false, false, false], builtinsRegistered: true };
}

async function runThread(d) {
  const { opts } = d.thread;
  rt.thread.ctl('online');
  const execPath = '/usr/local/bin/node';
  if (opts.spec.eval !== undefined) {
    setArgv([execPath, '[worker eval]', ...opts.argv], opts.execArgv);
    evalCjs(opts.spec.eval, '[worker eval]');
  } else if (opts.spec.url) {
    const url = opts.spec.url;
    const comma = url.indexOf(',');
    const meta = url.slice(5, comma);
    const body = url.slice(comma + 1);
    const code = /;base64$/.test(meta) ? new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))) : decodeURIComponent(body);
    const tmp = `/tmp/[worker-${process.pid}-${d.thread.tid}].mjs`;
    sys('writeFile', { path: tmp, flag: 'w' }, new TextEncoder().encode(code));
    setArgv([execPath, ...opts.argv], opts.execArgv);
    await runMainEsm(tmp);
  } else {
    let main;
    try {
      main = resolveMain(opts.spec.file);
    } catch {
      const e = new Error(`Cannot find module '${opts.spec.file}'`);
      e.code = 'MODULE_NOT_FOUND';
      e.requireStack = [];
      throw e;
    }
    setArgv([execPath, main.path, ...opts.argv], opts.execArgv);
    if (main.format === 'module' && !typeScriptOwnedByHook(main.path)) await runMainEsm(main.path);
    else runMainCjs(main.path);
  }
  scheduleExitCheck();
}

async function boot(d) {
  installAsyncContext();
  initSync({ module: d.wasm });
  rt.wasm = wasm;
  rt.config = d.config;
  const init = d.thread ? setupThread(d) : d.init;
  rt.init = init;
  setupChannel(d.sab);
  configureProcess(init);
  if (!d.thread) {
    installIpc(process);
    setupClusterWorker();
  }
  setupStdio(init);
  if (d.thread) Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, get: () => rt.thread.stdin });
  installGlobals();
  installErrorHandlers();
  installEsmBridge();
  hideWorkerGlobals();
  booted = true;
  for (const m of pendingMessages.splice(0)) dispatch(m.msg, m.bin);

  if (!init.builtinsRegistered) {
    try {
      sys('registerBuiltins', { exports: builtinExportNames() });
    } catch {}
  }

  rt.onIdle = () => {
    if (rt.exiting) return;
    process.emit('beforeExit', process.exitCode ?? 0);
    if (rt.refs <= 0) process.exit();
    else scheduleExitCheck();
  };

  if (d.thread) return runThread(d);

  if (rt.config.typescript === false) process.features.typescript = false;
  const opts = parseArgv(d.init.argv);
  if (process.features.typescript === 'transform') {
    try {
      hostSysRaw('tsMode', { mode: 'transform' });
    } catch {}
  }
  // NODE_OPTIONS: applied before the command line's own flags, and not part of process.execArgv.
  if (process.env.NODE_OPTIONS) {
    const env = parseArgv(['node', ...splitNodeOptions(process.env.NODE_OPTIONS), '--']);
    opts.requires.unshift(...env.requires);
    opts.imports.unshift(...env.imports);
  }
  if (opts.version) {
    process.stdout.write(NODE_VERSION + '\n');
    return process.exit(0);
  }
  if (opts.help) {
    process.stdout.write('Usage: node [options] [ script.js ] [arguments]\n       node -e "script" [arguments]\n\nOptions:\n  -e, --eval script    evaluate script\n  -p, --print script   evaluate script and print result\n  -r, --require mod    module to preload\n  --import mod         ES module to preload\n  --env-file file      load environment variables from file\n  -v, --version        print Node.js version\n');
    return process.exit(0);
  }

  for (const r of opts.requires) Module.createRequire(process.cwd() + '/')(r);
  for (const im of opts.imports) await globalThis.__owc_import(process.cwd() + '/', im);

  if (opts.test) return runTests([opts.script, ...opts.scriptArgs].filter((x) => x !== undefined), opts.execArgv);

  if (opts.evalCode !== null && opts.evalCode !== undefined) {
    setArgv(['/usr/local/bin/node', ...opts.scriptArgs.length || opts.script ? [opts.script, ...opts.scriptArgs].filter((x) => x !== undefined) : []], opts.execArgv);
    if (opts.inputType === 'module') {
      const tmp = `/tmp/[eval-${process.pid}].mjs`;
      sys('writeFile', { path: tmp, flag: 'w' }, new TextEncoder().encode(opts.evalCode));
      await runMainEsm(tmp);
    } else if (opts.inputType === 'module-typescript') {
      const tmp = `/tmp/[eval-${process.pid}].mjs`;
      sys('writeFile', { path: tmp, flag: 'w' }, new TextEncoder().encode(stripSource(opts.evalCode, tsEvalMode())));
      await runMainEsm(tmp);
    } else {
      const result = evalWithTypeScriptFallback(opts.evalCode, opts.inputType);
      if (opts.print) {
        const v = await result;
        process.stdout.write((typeof v === 'string' ? v : util.inspect(v, { colors: !!process.stdout.isTTY })) + '\n');
      }
    }
    scheduleExitCheck();
    return;
  }

  if (!opts.script || opts.script === '-') {
    setArgv(['/usr/local/bin/node', ...opts.scriptArgs], opts.execArgv);
    if (process.stdin.isTTY || opts.interactive) {
      startRepl();
      return;
    }
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      evalCjs(Buffer.concat(chunks).toString('utf8'), '[stdin]');
      scheduleExitCheck();
    });
    return;
  }

  let main;
  try {
    main = resolveMain(opts.script);
  } catch {
    return mainNotFound(opts.script);
  }
  setArgv(['/usr/local/bin/node', main.path, ...opts.scriptArgs], opts.execArgv);
  if (opts.check) {
    return process.exit(0);
  }
  // A TypeScript entry claimed by a loader hook (`tsx src/server.ts`) runs through that hook.
  if (main.format === 'module' && !typeScriptOwnedByHook(main.path)) {
    await runMainEsm(main.path);
  } else {
    runMainCjs(main.path);
  }
  scheduleExitCheck();
}
