# How WebContainers work — a technical analysis

This document analyses StackBlitz **WebContainers** (<https://webcontainers.io>), which run
Node.js toolchains inside a browser tab. It also explains how OpenWebContainer (OWC) reproduces
each mechanism.

Sources, and how much to trust each statement:

* **[verified]** — read directly from the published `@webcontainer/api@1.6.4` client package
  (MIT licensed, `dist/*.js`), which is the only open part of WebContainers.
* **[documented]** — stated in StackBlitz's public docs / blog posts / talks.
* **[inferred]** — deduced from observable behaviour and from what the platform forces any
  implementation to do. The WebContainer runtime itself is closed source.

---

## 1. The big picture

A WebContainer is a *micro operating system* implemented in the browser:

```
┌──────────────────────────── your page (editor / tutorial UI) ─────────────────────────────┐
│  @webcontainer/api  ── Comlink RPC over postMessage ──►  hidden <iframe> (stackblitz.com)   │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
                                                             │
                     ┌───────────────────────────────────────┴──────────────────────────────┐
                     │ "kernel": filesystem, processes, TTYs, virtual network, package mgr   │
                     │   (Rust → WebAssembly + JS)                                             │
                     └──────┬───────────────────────────┬───────────────────────────┬────────┘
                            │ SharedArrayBuffer/Atomics │                           │
                 ┌──────────▼────────┐       ┌──────────▼────────┐       ┌──────────▼─────────┐
                 │ Web Worker: node  │       │ Web Worker: node  │  …    │ Service Worker:    │
                 │ (browser's own JS │       │ (vite, tsc, …)    │       │ preview HTTP ⇄     │
                 │  engine + Node    │       │                   │       │ virtual TCP        │
                 │  builtins)        │       │                   │       │                    │
                 └───────────────────┘       └───────────────────┘       └────────────────────┘
```

The key insight **[documented]**: WebContainers do *not* compile Node.js (V8 + libuv) to
WebAssembly. JavaScript programs run on the **browser's own JS engine** inside Web Workers,
and everything that Node normally gets from the operating system — files, processes, sockets,
signals, TTYs — is provided by a WebAssembly "kernel". Node's builtin modules (`fs`, `http`,
`child_process`, …) are re-implemented on top of that kernel. This is why startup takes
milliseconds and why JS runs at full JIT speed, and also why native addons can never work.

## 2. Embedding and the client API [verified]

`@webcontainer/api` is a thin client. `WebContainer.boot()`:

1. Inserts a hidden `<iframe allow="cross-origin-isolated">` pointing at
   `https://stackblitz.com/headless?version=1.6.4[&coep=…][&client_id=…]`
   (`internal/iframe-url.js`, `DEFAULT_EDITOR_ORIGIN = 'https://stackblitz.com'`).
2. Waits for a `postMessage` of type `init` from that origin carrying a `MessagePort`, and
   wraps it with **Comlink** (an RPC-over-postMessage library, vendored in `dist/vendor`).
3. Calls `server.build({ host, version, workdirName, forwardPreviewErrors })` and then fetches
   `instance.fs()`, `instance.previewScript()`, `instance.runtimeInfo()` (`{ path, cwd }`).

Everything else is RPC: `spawn()` → `instance.run({command, args, cwd, env, terminal},
stdout, stderr, output)` where the three listeners are `Comlink.proxy`'d callbacks that
receive `Uint8Array` chunks, which the client decodes and pushes into a `ReadableStream`.
`process.input` is a `WritableStream` that forwards to `process.write(data)`; `resize()`
forwards terminal dimensions. `fs.*` methods map 1:1 to RPCs (`readFile`, `writeFile`,
`readdir`, `mkdir`, `rm`, `rename`, `watch`); binary payloads are **transferred** (zero-copy).

`mount()` accepts either a `FileSystemTree` JSON (`{ name: { file: { contents } } |
{ directory } | { file: { symlink } } }`) — serialised to JSON and transferred — or a binary
snapshot produced by `@webcontainer/snapshot`. `export()` serialises back (`json`, `binary`,
`zip`).

Other notable surface: `on('port' | 'server-ready' | 'preview-message' | 'error' |
'xdg-open' | 'code')`, `setPreviewScript()` (injects a script into every HTML document served
to previews), `reloadPreview(iframe)` (a `MessageChannel` handshake with the preview; falls back
to resetting `src`), an OAuth-style `auth` module (PKCE, `S256` code challenge, BroadcastChannel
`__wc_api_bc__`) for StackBlitz-account-gated usage, and `setupConnect()` for previews opened
in separate tabs (a relay page `/webcontainer/connect/*` that forwards MessagePorts between
`window.opener` and an iframe).

Implications:

* The kernel lives on **another origin** (`stackblitz.com`/`*.webcontainer-api.io`), so the
  host page only needs to allow it in an iframe. The host page itself must be
  cross-origin isolated (`COOP: same-origin` + `COEP: require-corp|credentialless`) so the
  iframe can be too (`allow="cross-origin-isolated"`).
* Only **one** WebContainer may be booted per page (`WebContainer._instance` guard).

## 3. Cross-origin isolation and synchronous system calls [documented + inferred]

Node APIs are largely **synchronous** (`fs.readFileSync`, `require()`, `child_process.execSync`).
A Web Worker cannot synchronously talk to another thread with `postMessage`. The only primitive
that allows a thread to *block* until another thread answers is `Atomics.wait` on a
`SharedArrayBuffer` — and browsers only expose `SharedArrayBuffer` on **cross-origin isolated**
pages (Spectre mitigation). That is the reason WebContainers require COOP/COEP headers and
why `coep: 'require-corp' | 'credentialless'` is a boot option.

The scheme (also what OWC does):

```
 worker (node)                                   kernel
 ─────────────                                   ──────
 encode request ──postMessage──────────────────► handle syscall
 Atomics.wait(ctrl, 0, PENDING)   … blocked …     write result into SharedArrayBuffer
                                  ◄──Atomics.notify(ctrl, 0)──
 read result, continue running JS synchronously
```

## 4. Processes [documented + inferred]

Each process is a **Web Worker**. A worker gets a fresh JS realm, so module caches, globals and
`process` are per-process, exactly like an OS process. The kernel keeps a process table (pid,
ppid, cwd, env, file descriptors), and routes stdio through pipes and pseudo-terminals.
`child_process.spawn` creates another worker through the kernel. Killing a process
terminates its worker — which is why `SIGKILL` always works even on a busy loop.

Node's "exit when the event loop is empty" semantic does not exist for workers, so the runtime
must track every handle (timers, sockets, servers, child processes, watchers, pending I/O) and
exit when none remain.

The shell is **`jsh`** **[documented]**, a custom bash-like shell bundled with the runtime,
supporting pipes, redirection, environment variables and common coreutils.

## 5. Filesystem [documented + inferred]

A single in-memory POSIX filesystem shared by all processes, with the project mounted at
`/home/<workdirName>` (`runtimeInfo.cwd`). It is not persisted across page loads (the host
app exports/mounts snapshots for persistence). `fs.watch` is supported (needed by every dev
server). Paths, symlinks (`node_modules/.bin`), permissions bits and inode semantics behave
like Linux because Node tooling depends on them.

## 6. Module loading [inferred]

The runtime must support CommonJS (`require`, sync, resolved through `node_modules`, `package.json`
`main`/`exports`/`imports`) and native ESM semantics (live bindings, cycles, top-level await,
`import.meta`). Browsers cannot resolve bare specifiers (`import 'react'`), so module sources
have to be transformed or served through a resolver. CJS↔ESM interop must follow Node's rules
(e.g. named exports of CJS detected statically, as with Node's `cjs-module-lexer`).

## 7. Networking and previews [documented + verified]

* **Virtual TCP.** `http.createServer().listen(3000)` doesn't open a real port; the kernel
  registers port 3000 for that process and emits `port`/`server-ready` with a URL.
* **Preview URLs** look like `https://<id>--3000--<hash>.local-credentialless.webcontainer-api.io`.
  A **Service Worker** on that origin intercepts every request of the preview page and forwards
  it into the virtual network; the in-container server answers and the bytes are streamed
  back as a `Response`. Because the preview is a *separate origin per port*, absolute URLs
  (`/style.css`) work naturally, and cookies/storage are isolated per app.
* `setPreviewScript()` and `forwardPreviewErrors` show that a **preview script is injected**
  into served HTML; it reports uncaught errors / console errors (`PreviewMessageType`:
  `PREVIEW_UNCAUGHT_EXCEPTION`, `PREVIEW_UNHANDLED_REJECTION`, `PREVIEW_CONSOLE_ERROR`) and
  handles reload requests (`LOCALSERVICE_WINDOW_RELOADED`). The same mechanism is what lets
  preview-side WebSockets (HMR) reach the virtual network.
* **Outbound** networking: browsers can't open raw sockets and are subject to CORS. HTTP from
  Node goes through `fetch` (with a CORS proxy where needed); raw TCP requires a relay
  (WebSocket ↔ TCP) — WebContainers ship this only for specific use-cases.

## 8. Package management [documented]

StackBlitz built a custom package manager (**Turbo**) that resolves from the npm registry,
downloads tarballs in parallel, extracts them straight into the in-memory FS and caches
aggressively, so that `npm install` is often faster than on a laptop. The `npm`, `pnpm` and
`yarn` commands are front-ends over it. Packages with native binaries are replaced by their
WebAssembly builds where they exist (e.g. `esbuild` → `esbuild-wasm`, `rollup` → `@rollup/wasm-node`);
`postinstall` scripts that compile C/C++ cannot run.

## 9. Constraints that shape every design decision

| Browser constraint | Consequence |
|---|---|
| No raw sockets, CORS everywhere | virtual TCP inside, Service Worker for inbound, proxy/relay for outbound |
| `SharedArrayBuffer` only when cross-origin isolated | COOP/COEP mandatory; `credentialless` to embed third-party resources |
| No synchronous cross-thread messaging | SAB + `Atomics.wait` syscalls |
| Workers don't exit when idle | explicit handle tracking for Node's exit semantics |
| Browser cannot resolve bare ESM specifiers | kernel-side resolver + source rewriting / SW module serving |
| No native code | WASM substitutes for native packages; C++ addons impossible |
| Tabs can be throttled / memory-limited | in-memory FS sized for typical projects; snapshots for persistence |
| Service Workers can't intercept WebSockets | WebSocket shim injected into preview pages |

## 10. How OpenWebContainer reproduces each piece

| WebContainer mechanism | OpenWebContainer implementation |
|---|---|
| Kernel in WASM | `crates/owc-core` (Rust) compiled to WASM via `crates/owc-wasm`; runs in a dedicated worker (`src/kernel-worker.js`) |
| Comlink RPC to a hidden iframe | `postMessage` RPC from the API (`packages/openwebcontainer/src/index.js`) to the kernel worker; same public API shape |
| SAB/Atomics syscalls | `src/runtime/rt.js` (worker) ⇄ `OwcKernel.syscall()`; 4 MiB shared buffer with chunked large responses |
| Processes = workers | `Kernel::spawn` → `Host::spawn_worker` (module workers running `owc-runtime.js`) or native Rust processes |
| jsh | `crates/owc-core/src/shell` — POSIX-ish parser/executor, line editor, completion, history |
| coreutils | `crates/owc-core/src/builtins.rs` (coreutils: ls, cat, cp, grep, find, sort, curl, …) and `crates/owc-core/src/applets/` (busybox-style: sed, awk, tar, gzip, xxd, …), over 140 commands in total, run as native processes |
| In-memory FS | `crates/owc-core/src/vfs.rs` — inode VFS with symlinks/hard links, watchers, JSON & binary snapshots |
| Module loading | CJS loader in `src/runtime/loader.js`; **native browser ESM** served by the Service Worker with specifiers rewritten in Rust (`crates/owc-jsmod`, a lexer that agrees with Node's `es-module-lexer`/`cjs-module-lexer` on 26.6k real npm files) |
| Node builtins | `packages/openwebcontainer/src/node/*` (fs, http, net, child_process, crypto & zlib backed by Rust, util.inspect ported from Node, …) |
| Virtual TCP + preview SW | `kernel/net.rs` (paired socket ids, real HTTP/1.1 bytes) + `src/sw.js` (path-based previews `/__owc/p/<id>-<port>/`) |
| Preview script | injected by the SW into preview documents: tunnels WebSockets (Vite HMR works) and rewrites `fetch`/XHR to `localhost` |
| Turbo package manager | `crates/owc-core/src/npm` — semver resolution, npm-style hoisting, parallel fetch, sha512 integrity, tar/gzip in Rust, lockfile v3, `.bin` links, `npx`, pnpm/yarn shims, WASM substitutes |
| Outbound proxy / relay | `crates/owc-proxy` — **Rust Cloudflare Worker**: CORS proxy, npm mirror with edge cache, WebSocket→TCP relay using `connect()`, host allow-lists |

Notable deliberate differences:

* **Single origin.** WebContainers isolate the kernel and every preview on dedicated
  origins. OWC runs on *your* origin (no third-party dependency, deployable anywhere), with
  previews under a path prefix. Absolute URLs inside previews are routed back by the Service
  Worker using the requesting client / referrer. The trade-off is weaker isolation between the
  host page and preview content (same origin) — fine for local/dev tooling, but for running
  untrusted code, serve OWC from a dedicated origin.
* **Native ESM instead of transpiling.** OWC loads ES modules with the browser's own module
  loader, so ESM semantics are exact rather than emulated.
* **Node 26 semantics.** OWC reports and emulates Node.js 26.14.0, including `require(esm)` and
  TypeScript type stripping (see [NODE_COMPAT.md](NODE_COMPAT.md)).
