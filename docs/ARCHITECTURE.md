# OpenWebContainer architecture

```
 host page (main thread)                                   process workers (one per Node process)
┌───────────────────────────────────────────────┐        ┌──────────────────────────────────────┐
│ openwebcontainer.js  (public API)              │        │ owc-runtime.js (module worker)        │
│  WebContainer.boot/spawn/mount/fs/on/export    │        │  rt.js       sync syscalls (Atomics)  │
│  host impl: workers, SAB responses, SW bridge  │◄──────►│  loader.js   CJS require + ESM bridge │
│  ws-bridge.js: RFC 6455 client for previews    │ post-  │  process/stdio/timers (liveness)      │
│ ┌───────────────────────────────────────────┐  │ Message│  node/*      fs http net child_process│
│ │ OwcKernel (Rust → WASM, owc-wasm)          │  │ + SAB  │              crypto zlib util …       │
│ │  vfs · processes · fds/pipes/tty · signals │  │        │  owc_wasm   Hasher/Hmac/ZStream       │
│ │  net (virtual TCP, HTTP bridge)            │  │        └──────────────────────────────────────┘
│ │  shell (jsh) · coreutils · npm/npx         │  │                     ▲ import() of ES modules
│ │  module resolver · module server (jsmod)   │  │                     │
│ └───────────────────────────────────────────┘  │        ┌────────────┴─────────────────────────┐
└───────────────────────────────▲────────────────┘        │ owc-sw.js (Service Worker, scope /)   │
                                │ client.postMessage       │  /__owc/vm/<cid>/{fs,builtin,missing} │
                                └──────────────────────────┤  /__owc/p/<cid>-<port>/…  previews    │
                                                           │  preview-runtime injection, WS relay  │
                                                           └───────────────────────────────────────┘
                     optional, same origin or remote:  owc-proxy (Rust Cloudflare Worker)
                     /__owc/proxy  /__owc/npm  /__owc/relay  /__owc/health   + static assets
```

## Crates and packages

| Path | What |
|---|---|
| `crates/owc-core` | Platform-independent kernel: `vfs`, `resolve`, `kernel/{mod,io,net,syscall,host}`, `shell/{parse,mod,editor}`, `builtins` (coreutils), `npm/{mod,tar}`, `modserve`. Compiles natively (tests) and to wasm32. |
| `crates/owc-jsmod` | Dependency-free JS lexer: ESM import analysis/rewriting, CJS export detection (cjs-module-lexer semantics), syntax detection. |
| `crates/owc-wasm` | `wasm-bindgen` bindings: `OwcKernel` + `Hasher`, `Hmac`, `pbkdf2`, `ZStream`, `zlib`. |
| `crates/owc-proxy` | Standalone Cloudflare Worker (workers-rs): CORS proxy, npm mirror, TCP relay, static hosting. |
| `packages/openwebcontainer` | JS: public API, worker runtime, Node builtins, Service Worker. |
| `examples/demo` | Demo IDE (xterm.js terminal, editor, preview). |
| `tests/e2e` | Playwright suite run against `wrangler dev`. |

## Kernel

The kernel is single-threaded and event-driven (it lives on the page's main thread, which never
blocks). State: `Vfs`, process table, zombie exit cells, `Net`, watchers, TTYs. All embedder
interaction goes through the `Host` trait (`kernel/host.rs`): spawn/terminate workers, post
messages, complete deferred syscalls, write to output sinks, emit events, stream preview HTTP,
raw sockets, `fetch`, `sleep`, `spawn_local`, `now`. A native test host (`tests/shell_integration.rs`)
drives the same kernel with a `LocalPool`.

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
`Atomics.wait` on `ctrl[0]`. Kernel side: `OwcKernel.syscall()` returns the response immediately
(`Some`) or defers it (`None`, later `Host::complete_syscall`). Responses larger than the 4 MiB
shared buffer are streamed in chunks (`{t:'more'}` handshake).

| Group | Synchronous ops |
|---|---|
| fs | `stat exists access readFile writeFile readdir mkdir rmdir unlink rm rename copyFile cp symlink readlink link realpath chmod utimes truncate mkdtemp open close read write fstat ftruncate watch unwatch` |
| modules | `resolve loadCjs registerBuiltins rewriteCjs` |
| process | `spawn spawnSync kill chdir signals ttyRaw ttySize ps sleep exit info` |
| net | `listen unlisten connect` |

Asynchronous messages (fire-and-forget): `write`, `stdinStart/stdinStop`, `readAsync`,
`childWrite/childEnd`, `sockWrite/sockEnd/sockClose`, `exit`, `event`. Kernel → worker messages:
`stdin`, `stdinEnd`, `signal`, `resize`, `childData/childEnd/childExit`, `conn`, `sockData/sockEnd/
sockClose`, `watch`, `readResult`.

Deferred syscalls are what make `execSync`/`spawnSync` work: the parent worker stays blocked in
`Atomics.wait` while the kernel (main thread) keeps running the child to completion.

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
* Ambiguous `.js` (no `"type"`) is syntax-detected like Node 22.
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
  `--import` are applied before the command line's own flags. ESM loader hooks
  (`module.register`) are accepted but not executed.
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

* **Previews**: SW → host page `owc-http` → `Kernel::http_request` serialises the request onto a
  bridge socket; `RespParser` (Rust, httparse) streams head/chunks back to the SW `Response`.
  `Location` headers are rewritten into the preview prefix. Absolute-path subresource requests
  from preview pages are routed by referrer or `clientId`.
* **Preview runtime** (injected into preview documents by the SW): replaces `WebSocket` with a
  tunnel (preview → SW → host `WsBridge` → raw kernel socket, real RFC 6455 framing) and rewrites
  `fetch`/XHR to `localhost:<port>` into preview URLs.
* **Outbound**: `http(s).request` / global `fetch` to non-local hosts use `fetch` through
  `owc-proxy /proxy?url=` (cookies via `x-owc-cookie` / `x-owc-set-cookie`, manual redirects);
  `net.connect`/`tls.connect` to external hosts use the `/relay` WebSocket→TCP bridge (TLS
  terminated at the edge with `secureTransport`).

## npm

`npm install` (`npm/mod.rs`): read `package.json` (or a matching `package-lock.json` for an exact
tree), BFS over dependencies with parallel abbreviated-packument fetches, version choice per
npm (`latest` tag preferred when it satisfies), hoist to root when free else nest, auto-install
non-optional peers, skip optional native packages (`os`/`cpu`), substitute WASM builds for
`rollup`/`esbuild`, download tarballs (10 parallel, retried, cached in memory), verify
`integrity`, gunzip+untar in Rust directly into the VFS, prune extraneous packages, link
`.bin`, write lockfile v3. Lifecycle scripts of dependencies are skipped (reported).
`npm run` executes scripts through `jsh` with `node_modules/.bin` on `PATH` and `pre`/`post`
hooks; `npx` runs local bins or installs into `/home/.npm/_npx/<pkg>`.

## Security model

* Everything runs inside the browser sandbox; the only privileged component is the optional
  proxy. Configure `ALLOWED_HOSTS` on public deployments (an open proxy is abusable).
* Previews share the host page's origin (path-based). For untrusted code, host OWC on its own
  origin so preview content cannot reach your application's cookies/storage.
* No `eval` restrictions are imposed beyond the browser's; programs can do anything a web
  worker on your origin can do.

## Known limitations / roadmap

* Native addons (`.node`) and C/C++ build steps cannot run (WASM substitutes only).
* **`worker_threads.Worker` and `node:wasi`** are the main missing pieces. They are required by
  Rolldown's WebAssembly build (Vite 8, Nuxt 4, SvelteKit 3, Astro 6+) and other napi-rs WASI
  packages (e.g. oxc-parser); the templates therefore use Vite 7 / SvelteKit 2 / Astro 5. Until
  worker_threads exists, `ESBUILD_WORKER_THREADS=0` makes esbuild's `transformSync` use its
  child-process path.
* `cluster`, `dgram`, an HTTP/2 transport (the `http2` module surface exists), crypto ciphers/signatures are not
  implemented yet (clear `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` errors).
* The filesystem is in memory; persist via `export()`/`mount()` snapshots.
* Kernel runs on the host page's main thread — very CPU-heavy kernel work (huge `npm install`s)
  can cause jank; moving it into a dedicated worker is a planned improvement.
* Git is a stub.
