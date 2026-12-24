# OpenWebContainer architecture

This document covers how the pieces fit together. For the public API and hosting setup, see the
[README](../README.md). For per-module Node.js status, see [NODE_COMPAT.md](NODE_COMPAT.md).

```mermaid
flowchart LR
  subgraph page["Host page (main thread)"]
    api["<b>openwebcontainer.js</b><br/>public API: boot, spawn,<br/>mount, fs, on, export"]
  end

  subgraph kw["Kernel worker"]
    host["<b>owc-kernel.js</b><br/>process workers, syscalls,<br/>SW requests, WS bridge"]
    kernel["<b>OwcKernel</b> (Rust, WASM)<br/>vfs, processes, tty, net,<br/>jsh, coreutils, npm,<br/>module server"]
    host --- kernel
  end

  subgraph procs["Process workers (one per process and thread)"]
    rt["<b>owc-runtime.js</b><br/>sync syscalls (Atomics),<br/>CJS/ESM loader,<br/>Node builtins"]
  end

  sw["<b>owc-sw.js</b><br/>Service Worker:<br/>ES modules, previews,<br/>WebSocket relay"]
  proxy["<b>owc-proxy</b> (optional)<br/>CORS proxy, npm mirror,<br/>TCP relay"]

  api <-->|"RPC, events, output"| host
  host <-->|"postMessage + SAB"| rt
  rt -->|"import()"| sw
  sw -->|"requests, forwarded<br/>to the kernel"| api
  rt -.->|"outbound HTTP/TCP"| proxy
  host -.->|npm| proxy
```

## Crates and packages

| Path | What |
|---|---|
| `crates/owc-core` | Platform-independent kernel: `vfs`, `resolve`, `kernel/{mod,io,net,syscall,host}`, `shell/{parse,mod,editor}`, `builtins` (coreutils), `applets/{text,sed,awk,files,archive,sys}` (busybox-style applets), `npm/{mod,tar}`, `modserve`. Compiles natively (tests) and to wasm32. |
| `crates/owc-jsmod` | Dependency-free JS lexer: ESM import analysis/rewriting, CJS export detection (cjs-module-lexer semantics), syntax detection. |
| `crates/owc-wasm` | `wasm-bindgen` bindings: `OwcKernel` + `Hasher`, `Hmac`, `pbkdf2`, `ZStream`, `zlib`. |
| `crates/owc-proxy` | Standalone Cloudflare Worker (workers-rs): CORS proxy, npm mirror, TCP relay, static hosting. |
| `packages/nodejs` | JS: public API, kernel worker, process worker runtime, Node builtins, Service Worker. |
| `packages/{python,ruby,php,java}` | Language packages: a launcher that runs in a process worker, plus the language's WebAssembly runtime (see [Languages](#languages)). |
| `examples/*` | Small single-purpose examples of the API (`hello-node`, `express-preview`, `terminal`, `filesystem`, `processes`, `vite-hmr`). |
| `examples/demo` | Demo IDE (xterm.js terminal, editor, preview); framework starters in `examples/demo/templates/`. |
| `tests/e2e` | Playwright suite run against `wrangler dev`. |

## Kernel

The kernel is single-threaded and event-driven. It runs in a dedicated module worker
(`src/kernel-worker.js`, built as `owc-kernel.js`) that never blocks, so CPU-heavy kernel work
(large `npm install`s, untarring, serving modules) does not cause jank on the page. State: `Vfs`, process table, zombie exit cells, `Net`, watchers, TTYs. All embedder
interaction goes through the `Host` trait (`kernel/host.rs`): spawn/terminate workers, post
messages, complete deferred syscalls, write to output sinks, emit events, stream preview HTTP,
raw sockets, `fetch`, `sleep`, `spawn_local`, `now`. A native test host (`tests/shell_integration.rs`)
drives the same kernel with a `LocalPool`.

**Page ⇄ kernel worker.** The public API (`src/index.js`) is a thin client. Each operation
(`fs.*`, `mount`, `export`, `spawn`, process input/kill/resize, `stats`) is a
`{t:'call', id, m, a}` message answered by `{t:'ret', id, ok|err}`. Errors keep their
`code`/`errno`/`syscall`/`path`. All calls travel on one channel, so they run in order. The
kernel worker pushes `out` (output of API-spawned processes, keyed by sink), `exit` and `ev`
messages (`port`, `watch`, `xdg-open`, `error`). The Service Worker only talks to window clients,
so the page forwards its requests (`owc-module`, `owc-http`, `owc-ws`, `owc-ping`) to the kernel
worker unchanged, transferring their reply `MessagePort`s. From then on the Service Worker and the
kernel worker talk to each other directly. Process workers are nested workers of the kernel worker.
Terminating the kernel worker (`teardown()`) therefore ends the kernel and every process at once.

**Processes** are `Worker` (Node programs) or `Native` (Rust `async fn(Ctx) -> i32`: the shell, npm,
coreutils). Native processes are `Abortable` futures, so signals cancel them; dropping a process
drops its fd table, which closes pipe write ends and propagates EOF.

**File descriptions** (`kernel/io.rs`): `PipeR`/`PipeW` (refcounted ends, EOF when the last writer
drops), `Tty` (cooked mode line discipline with echo/erase/kill/^C/^D/^Z, raw mode for line
editors, `onlcr`), `File` (inode + offset), `Sink` (embedder output stream), `Null`.

**Command resolution** (`Kernel::resolve_command`): PATH lookup; marker files
(`#!/usr/bin/env -S owc-builtin <name>`) in `/bin` and `/usr/local/bin` map to native programs;
JS files / node shebangs run as `node <file>`; sh shebangs and plain text run under `jsh`.

**Signals**: workers tell the kernel which signals have JS handlers (`signals` syscall). Others get
the default action — termination — applied by the kernel even if the worker is stuck in a busy
loop. `^C` on a TTY signals the foreground process group (the shell sets `fg_pgid` per job).

## Syscall protocol

Frame: `u32 LE json_len | JSON | binary`. Worker side: write request, `postMessage({t:'sys'})`,
`Atomics.wait` on `ctrl[0]`. Each thread of a process (its main thread and every `worker_threads`
thread) has its own shared buffer — a syscall *channel* (`chan` 0 = main thread, otherwise the
thread id). Kernel side: `OwcKernel.syscall()` returns the response immediately
(`Some`) or defers it (`None`, later `Host::complete_syscall`). Responses larger than the 4 MiB
shared buffer are streamed in chunks (`{t:'more'}` handshake).

| Group | Synchronous ops |
|---|---|
| fs | `stat exists access readFile writeFile readdir mkdir rmdir unlink rm rename copyFile cp symlink readlink link realpath chmod utimes truncate mkdtemp open close read write fstat ftruncate watch unwatch` |
| modules | `resolve loadCjs registerBuiltins rewriteCjs` |
| host (`hostSys`, answered by the kernel worker's JS host) | `stripTypes tsMode loadAsset assetUrl fetch` |
| process | `spawn spawnSync kill chdir signals ttyRaw ttySize ps sleep exit info` |
| net | `listen unlisten connect`, and `blockListen blockAccept blockConnect blockRecv blockSend blockShutdown blockClose blockPoll` (see [Languages](#languages)) |

Asynchronous messages (fire-and-forget): `write`, `stdinStart/stdinStop`, `readAsync`,
`childWrite/childEnd`, `sockWrite/sockEnd/sockClose`, `exit`, `event`. Kernel → worker messages:
`stdin`, `stdinEnd`, `signal`, `resize`, `childData/childEnd/childExit`, `conn`, `sockData/sockEnd/
sockClose`, `watch`, `readResult`.

Deferred results, and every kernel → worker message, go to the channel that asked for them:
the kernel records the current channel when a server starts listening, a socket connects, a
child is spawned or a watcher is added, so a server running in a worker thread (Nitro's dev
server, for one) receives its own connections.

Deferred syscalls are what make `execSync`/`spawnSync` work: the parent worker stays blocked in
`Atomics.wait` while the kernel (in its own worker) keeps running the child to completion.

## Module loading

* `require()` → one `loadCjs` syscall that resolves (Node algorithm incl. `exports`/`imports`
  conditions, symlink realpath) and returns the source (shebang stripped, dynamic `import()`
  rewritten to `__owc_import(__filename, …)`), which is wrapped and evaluated with a
  `sourceURL` for proper stack traces.
* ES modules are loaded with the browser's `import()`. The Service Worker receives
  `/__owc/vm/<cid>/fs/<abs path>` requests and asks the kernel (`serve_module`), which:
  * for ESM: rewrites every specifier to an absolute VM URL (or a `missing?spec=` module that
    throws `ERR_MODULE_NOT_FOUND`), rewrites `import()`/`import.meta`;
  * for CJS imported from ESM: emits a facade `const __m = __owc_require(path); export default __m;
    export const name = __m.name …` with names from `analyze_cjs` (re-exports followed);
  * for builtins: facade over `__owc_builtin(name)` with export names registered by the runtime;
  * JSON as `application/json` (Node requires `with { type: 'json' }`).
* Ambiguous `.js` and `.ts` (no `"type"`) are syntax-detected like Node 22.7+/26.
* **TypeScript** (Node 26 strips types by default; `src/typescript.js`, `runtime/typescript.js`):
  `.ts`/`.mts`/`.cts` get their types stripped by amaro, Node's own stripper (SWC compiled to
  WebAssembly). amaro is loaded on demand in the kernel worker, from the VFS (`node_modules/amaro`) or
  from `typescript.amaroUrl`. `require()` asks for stripping with a **host syscall** (`hostSys`): it
  uses the same frame and Atomics wait as `sys`, but the JS host answers it asynchronously
  instead of the kernel. The kernel's `loadCjs` returns TS sources untouched, so the runtime
  strips first and then applies the CommonJS rewrite. For ES modules, the host handles the Service
  Worker's request for a `.ts` file: it strips the source and passes the result to
  `serveModuleSource`, which applies the usual ESM rewrite or CJS facade. TypeScript under
  `node_modules` is rejected (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), as in Node.
* **`require(esm)`** (Node 22.12+ semantics): browsers can only load ES modules asynchronously, so
  an ES module reached through `require()` is parsed with acorn (`runtime/require-esm.js`) and
  turned into a synchronous function: static imports are hoisted and loaded with ESM `import`
  conditions; references to imported names become namespace property reads (`a` →
  `__owc_i0.a`) so bindings stay live and cycles work; exports are getters on a sorted,
  null-prototype namespace defined before the body runs. Top-level await throws
  `ERR_REQUIRE_ASYNC_MODULE`; `__esModule` and `export { x as "module.exports" }` behave like
  Node. A module loaded both ways gets two instances (one native, one transformed).
* **Loader hooks**: a patched `Module._resolveFilename` and handlers registered in
  `Module._extensions` (by longest extension, e.g. `.ts`) are honoured, so tsx, ts-node,
  `@babel/register` and pirates-based hooks work for CommonJS. `NODE_OPTIONS` `--require` /
  `--import` are applied before the command line's own flags. Synchronous hooks from
  `module.registerHooks()` (Node 23.5+) run for `require()`, using Node's chaining and
  `shortCircuit` rules. ESM loader hooks (`module.register`) are accepted but not executed.
* **`node:sqlite`** (`node/sqlite.js`, `node/_sqlite_wasm.js`) uses the official SQLite build
  (`sqlite3.wasm` from `@sqlite.org/sqlite-wasm`, shipped as `owc-sqlite3.wasm`). Its JS glue is
  asynchronous, but `new DatabaseSync()` is not, so the glue is skipped. Instead, the runtime
  provides the module's 36 POSIX/WASI imports (`openat`, `fd_read`, `fstat64`, `fcntl`, `mmap`, …)
  on top of the container's synchronous `fs`. SQLite's own `unix` VFS (set as the default, which
  enables WAL) then reads and writes real VFS files. The first database open fetches the wasm with
  the `loadAsset` host syscall (the host caches it for the container), and the worker compiles it
  synchronously. C callbacks (user-defined functions, authorizer, changeset conflict handlers) go
  into the module's function table through small generated wasm thunks.
* Dynamic `import()` accepts `file:` URLs and query strings (`./config.js?t=…` gives a fresh
  instance, like Node).

## AsyncLocalStorage

Node propagates `AsyncLocalStorage` through V8's async context frames; browsers have no engine
support, so the runtime carries the current frame itself (`runtime/async-context.js`):

* **`await`**: CommonJS modules, require()d ES modules and `eval("…")` strings (webpack's
  eval devtools, e.g. the Next.js dev server) are transformed at load time
  (`runtime/await-transform.js`): `await X` → `__owc_r(__owc_c(), await __owc_w(X))`, which
  restores the frame captured before the await on fulfilment *and* rejection; `for await` loops
  are wrapped the same way. Only text is inserted, so line numbers are unchanged.
* `Promise#then` callbacks, timers, `setImmediate`, `process.nextTick` and `queueMicrotask`
  run in the frame that was current when they were scheduled.
* Every event delivered by the kernel starts in the root frame.

Native ES modules served to the browser are not transformed, so awaits inside them do not
propagate a store (frameworks' server code is CommonJS or webpack output, which is covered).

## Processes and IPC

* `child_process.fork()` / `stdio: [..., 'ipc']` create a real IPC channel: the parent sets
  `NODE_CHANNEL_FD` like Node, the kernel routes `ipcSend`/`ipcDisconnect` messages between the
  two workers, payloads use Node's default JSON serialization, and `process.send`,
  `process.connected`, `process.channel.ref()/unref()` and the `disconnect` events behave like
  Node (the child stays alive while it listens).
* `WebContainerProcess.kill()` signals the process's whole process group.

## Worker threads and WASI

* **`worker_threads`** (`node/worker_threads.js`): `new Worker()` asks the kernel worker to start a
  new Web Worker running the same runtime. It is created by the kernel worker rather than nested inside
  the process' worker, so it boots even while its parent is blocked in `Atomics.wait` — which is
  how emnapi/napi-rs spawn threads synchronously. A thread shares its process' kernel state (pid,
  fds, cwd) through a syscall channel of its own, and gets its own `process.env` copy, argv,
  `workerData` and environment data. `postMessage` uses a native `MessageChannel`, so structured
  cloning, transfer lists, `SharedArrayBuffer`, `WebAssembly.Memory`/`Module` and transferred
  ports behave natively; native `MessagePort`s get Node's `on/once/off`, `ref/unref` (a port
  with message listeners, or explicitly ref'd, keeps the loop alive) and `close` events.
  `process.exit()` and uncaught errors end only the thread ('exit' / 'error' on the `Worker`,
  ordered after its messages); `terminate()`, `unref()`, `stdout/stderr: true`, `stdin: true`,
  `eval`, `file:`/`data:` URLs, ES module workers, nested workers and a process-scoped
  `BroadcastChannel` are supported. `receiveMessageOnPort()` cannot be (native ports only deliver
  through the event loop), so esbuild's `transformSync` keeps using its child-process path
  (`ESBUILD_WORKER_THREADS=0`).
* **`node:wasi`** (`node/wasi.js`): WASI preview1 (`wasi_snapshot_preview1` / `wasi_unstable`)
  on top of the container fs, like Node's uvwasi: a WASI fd table (stdio, preopens, files backed
  by kernel fds, directories by path), sandboxing to the preopens (`ENOTCAPABLE`), clocks,
  `poll_oneoff` sleeps, `random_get`, `proc_exit` with `returnOnExit`. Works with shared memory.
* **npm**: optional dependencies built for the `wasm32` CPU (napi-rs `*-wasm32-wasi` bindings)
  are installed, and napi-rs loaders fall back to them when no native binding matches — this is
  what runs Rolldown (Vite 8), Tailwind CSS 4's oxide and oxc. `lightningcss` (no WASI build) gets
  `lightningcss-wasm` installed next to it plus a `lightningcss-linux-x64-gnu` alias package.

## Event-loop liveness

`rt.js` keeps a ref count. Holders: timers (Node `Timeout`/`Immediate` with `ref/unref/refresh`),
listening servers, open sockets, children, watchers, flowing stdin, pending async fs reads,
dynamic imports, `fetch` and body reads, WebAssembly compilation. When the count drops to zero
the runtime waits two macrotasks, emits `beforeExit`, and exits with `process.exitCode`.

## Networking

* **Unix domain sockets**: `server.listen(path)`, `net.connect(path)` and http `socketPath` use a
  kernel table keyed by socket path (a placeholder file is created and unlinked on close, like
  libuv); `EADDRINUSE`, `ENOENT` and `ECONNREFUSED` follow Node.
* Requests to the page's own service endpoints (`<origin>/__owc/…`, e.g. the npm mirror) always
  use the real network, even when the page is served from localhost.
* Preview requests are presented to the dev server as coming from its own
  `http://localhost:<port>` origin (`Host`, `Origin` and `Referer` are mapped), which
  satisfies Next.js `allowedDevOrigins` and Vite's host checks.

`kernel/net.rs`: `listen(port)` registers the worker; `connect(port)` creates a *pair* of socket
ids (one per endpoint, so a process can talk to itself) and posts `conn` to the listener. Bytes are
real HTTP/1.1 — the JS `http` module includes a full incremental parser (chunked, keep-alive,
upgrade, 100-continue) — so `net`, `http`, `ws`, Express, Vite all compose naturally.

* **Previews**: SW → host page → kernel worker `owc-http` → `Kernel::http_request` serialises the request onto a
  bridge socket; `RespParser` (Rust, httparse) streams head/chunks back to the SW `Response`.
  `Location` headers are rewritten into the preview prefix. Absolute-path subresource requests
  from preview pages are routed by referrer or `clientId`.
* **Preview runtime** (injected into preview documents by the SW): replaces `WebSocket` with a
  tunnel (preview → SW → kernel worker `WsBridge` → raw kernel socket, real RFC 6455 framing) and rewrites
  `fetch`/XHR to `localhost:<port>` into preview URLs.
* **Outbound**: `http(s).request` / global `fetch` to non-local hosts use `fetch` through
  `owc-proxy /proxy?url=` (cookies via `x-owc-cookie` / `x-owc-set-cookie`, manual redirects);
  `net.connect`/`tls.connect` to external hosts use the `/relay` WebSocket→TCP bridge (TLS
  terminated at the edge with `secureTransport`).

## npm

`npm install` (`npm/mod.rs`): read `package.json` (or a matching `package-lock.json` for an exact
tree), BFS over dependencies with parallel abbreviated-packument fetches, version choice per
npm (`latest` tag preferred when it satisfies), hoist to root when free else nest, auto-install
non-optional peers, skip optional native packages (`os`/`cpu`, except `wasm32` ones), substitute WASM builds for
`rollup`/`esbuild`, download tarballs (10 parallel, retried, cached in memory), verify
`integrity`, gunzip+untar in Rust directly into the VFS, prune extraneous packages, link
`.bin`, write lockfile v3. Lifecycle scripts of dependencies are skipped (reported).
`npm run` executes scripts through `jsh` with `node_modules/.bin` on `PATH` and `pre`/`post`
hooks; `npx` runs local bins or installs into `/home/.npm/_npx/<pkg>`.

## Languages

A language package is data: command names, asset URLs and a launcher script (`LanguagePackage` in
`packages/nodejs/src/index.d.ts`). `boot({ languages })` writes one small script per command to
`/usr/local/bin`:

```js
#!/usr/bin/env node
require('owc:host').runAsset('python/launcher.js');
```

So `python app.py` is a normal process: a worker running the Node runtime, whose program loads the
language's wasm and connects it to the container. Files go through the runtime's synchronous `fs`, so
every language sees the same VFS. The kernel worker fetches each asset on first use and keeps it for
the container's lifetime (`*.gz` assets are decompressed, as static hosts limit file sizes).

Launchers get what Node's API lacks from `owc:host` (`src/runtime/host.js`):

* **Blocking sockets.** Python's and Ruby's `accept()` and `recv()` block, so the worker never returns
  to its event loop to receive `conn` and `sockData` messages. For these sockets the kernel queues
  connections and buffers bytes (`kernel/blocking.rs`). `blockPoll` is a deferred syscall that waits for
  any of a set of ports and sockets; the other operations answer at once, with `EAGAIN` if there is
  nothing yet. Both kinds of socket talk to each other and to previews.
* **Synchronous HTTP** (`fetchSync`), done by the kernel worker: directly for GET and HEAD when the
  server allows CORS, through the proxy otherwise.

A `#!` line may name any interpreter on `PATH`, so `./script.py` works too.

## Security model

* Everything runs inside the browser sandbox; the only privileged component is the optional
  proxy. Configure `ALLOWED_HOSTS` on public deployments (an open proxy is abusable).
* Previews share the host page's origin (path-based). For untrusted code, host OWC on its own
  origin so preview content cannot reach your application's cookies/storage.
* No `eval` restrictions are imposed beyond the browser's; programs can do anything a web
  worker on your origin can do.

## Known limitations / roadmap

* Native addons (`.node`) and C/C++ build steps cannot run (WASM substitutes only).
* `worker_threads.receiveMessageOnPort()` always returns `undefined` (see above); libraries that
  need synchronous replies from a worker (synckit) fail.
* `cluster`, `dgram`, an HTTP/2 transport (the `http2` module surface exists), crypto ciphers/signatures are not
  implemented yet (clear `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` errors).
* The filesystem is in memory. Persist it with `export()`/`mount()` snapshots.
* `export()` of a very large tree (gigabytes of `node_modules`) can exhaust the kernel's 4 GiB
  wasm32 memory. Export the directories you need, or use `excludes`.
* Git is a stub.
