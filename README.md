# OpenWebContainer

[![CI](https://github.com/jamiephan/openwebcontainer/actions/workflows/ci.yml/badge.svg)](https://github.com/jamiephan/openwebcontainer/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jamiephan/openwebcontainer?include_prereleases&sort=semver)](https://github.com/jamiephan/openwebcontainer/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**▶ Live demo: <https://openwebcontainer-demo.jamiephan.workers.dev>** (deployed from `main`)

**An open-source, in-browser Node.js runtime written in Rust + WebAssembly**, with an API
compatible with the core of [`@webcontainer/api`](https://webcontainers.io). Boot a container in
milliseconds, run `npm install`, Node scripts, an interactive shell, and real dev servers
(Express, Vite with HMR) entirely inside a browser tab — plus an optional **Rust Cloudflare
Worker** for outbound networking.

```js
import { WebContainer } from 'openwebcontainer';

const wc = await WebContainer.boot();
await wc.mount({
  'package.json': { file: { contents: '{"dependencies":{"express":"^4"}}' } },
  'index.js': { file: { contents: `require('express')().get('/', (q, s) => s.send('hi')).listen(3000)` } },
});
const install = await wc.spawn('npm', ['install']);
install.output.pipeTo(new WritableStream({ write: (d) => console.log(d) }));
await install.exit;

wc.on('server-ready', (port, url) => (document.querySelector('iframe').src = url));
await wc.spawn('node', ['index.js']);
```

- 📖 **[How WebContainers work](docs/ANALYSIS.md)** — a deep technical analysis and how each piece maps to this project
- 🏗️ **[Architecture](docs/ARCHITECTURE.md)** — kernel, syscall protocol, module loading, networking, npm
- ✅ **[Node.js compatibility matrix](docs/NODE_COMPAT.md)** — per-module and per-feature status against Node 26.14.0
- ☁️ **[Proxy worker](crates/owc-proxy/README.md)** — CORS proxy, npm mirror, TCP relay on Cloudflare

## What works

| Area | Status |
|---|---|
| Kernel | In-memory POSIX VFS (symlinks, hard links, watchers, snapshots), processes as Web Workers, pipes, TTYs with line discipline, signals & job control, sync syscalls via `SharedArrayBuffer` + `Atomics` |
| Shell (`jsh`) | pipelines, `&& \|\| ;`, redirections (`> >> < 2>&1 &>` heredocs), quoting, `$VAR ${x:-y} ${x##*/} $(…) $((…))`, globbing, `if/while/for/case`, functions, aliases, history, tab completion; ~140 coreutils and busybox-style applets in Rust (`ls cat grep find sort sed awk tr cut xargs tar gzip unzip xxd od diff timeout date …`) |
| Node.js (**v26.14.0**, [matrix](docs/NODE_COMPAT.md)) | **TypeScript type stripping** (`node app.ts`, `.mts`/`.cts`, with Node's own amaro), CommonJS & **native ESM** (live bindings, cycles, TLA, `import.meta`), CJS↔ESM interop like Node incl. `require(esm)`, `fs` (sync/callback/promises/streams/watch), `http`/`https`/`net` (real HTTP/1.1 over virtual TCP), `child_process` (`spawn`, `exec`, `execSync`, `spawnSync`, `fork` with IPC), **`worker_threads`** (real threads, `SharedArrayBuffer`/`Atomics`, transferable ports), **`node:wasi`**, `AsyncLocalStorage` across `await`, unix domain sockets, `NODE_OPTIONS`, CommonJS loader hooks (tsx) and `module.registerHooks`, `crypto` (hashes/HMAC/PBKDF2 in Rust), `zlib` (Rust), `util.inspect` ported from Node, `readline`, `events`, `stream`, `timers`, **`node:sqlite`** (official SQLite wasm build, file-backed), Web Storage, REPL, `node -e/-p`, `--env-file` |
| npm | `npm install/ci/uninstall/run/start/test/exec/init/ls/view`, `npx`, `pnpm`/`yarn` shims; semver resolution, hoisting, peer deps, sha512 integrity, lockfile v3, `.bin` links, WASM substitutes for `esbuild`/`rollup`, napi-rs `wasm32-wasi` bindings (Rolldown, Tailwind's oxide, oxc), `lightningcss-wasm` |
| Previews | Service Worker serves `http://<origin>/__owc/p/<id>-<port>/`; absolute paths, redirects, streaming, **WebSockets tunnelled** (Vite HMR works) |
| Outbound | `fetch`/`http(s)` via CORS proxy; raw TCP/TLS via WebSocket relay (Rust Cloudflare Worker) |
| Frameworks (demo templates, tested in CI) | The default starters of **Next.js 16** (`create-next-app`: App Router, TypeScript, Tailwind, Fast Refresh), **Nuxt 4**, SvelteKit 3 (`sv create` demo app), Astro 7 (`basics`), React 19 / Vue 3 / Svelte 5 / vanilla on **Vite 8** (`create-vite`: Rolldown, +HMR), Fastify 5 (`fastify-cli`), Hono 4 (`create-hono`), plus Tailwind CSS 4, Express, Koa 3, Socket.IO 4, TypeScript via tsx (see [`examples/demo/templates/`](examples/demo/templates/)) |

Not supported: native addons / C++ builds (packages with a WebAssembly build work),
`worker_threads.receiveMessageOnPort`, `cluster`, an HTTP/2 transport, crypto ciphers &
signatures, git (stub). See [limitations](docs/ARCHITECTURE.md#known-limitations--roadmap).

## Requirements

* A modern browser with module workers and Service Workers (Chrome/Edge, Firefox, Safari 16.4+).
* The page **must be cross-origin isolated**:
  ```
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp      (or credentialless)
  ```
* `owc-sw.js` must be served so that its scope covers the page (serve it from `/` or send
  `Service-Worker-Allowed: /`).

## Build & run

Toolchain: Rust (with `wasm32-unknown-unknown`), `wasm-pack`, Node ≥ 18. (`worker-build` for the proxy.)

```bash
npm install
```

```bash
npm run build        # wasm-pack + esbuild → packages/openwebcontainer/dist and dist/web (demo)
```

```bash
npm run dev          # wrangler dev: demo + proxy on http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787> — the demo boots a container, loads the Express template, runs
`npm install && npm start` in the terminal and shows the preview. Pick another starter from the
**Template** menu (Next.js, Nuxt, SvelteKit, Astro, React, Vue, Svelte, Tailwind, Fastify, Hono, Koa,
Socket.IO, TypeScript, …). The editor is **Monaco** (syntax highlighting, IntelliSense,
Ctrl/⌘+S); the **Files** pane can create, rename, delete, upload and download files and folders,
accepts drag and drop, and can open a folder from your computer (File System Access API). Open more terminals with **+** (or Ctrl+Shift+T); each tab runs its own
`jsh` session, and closing a tab (× or `exit`) hangs up the jobs started in it.

Smaller, single-purpose examples of the API (Node, an Express preview, an interactive terminal,
the file system, processes, Vite HMR) are at <http://127.0.0.1:8787/examples/>; see
[`examples/`](examples/README.md).

## Tests

```bash
cargo test --workspace                         # kernel, shell, npm, VFS, resolver, lexer (native)
```

```bash
node --test packages/openwebcontainer/test/node-polyfills/   # 293 Node-parity tests for builtins
```

```bash
npm test                                       # Playwright e2e in headless Chromium against wrangler dev
```

```bash
node tests/e2e/run.mjs --stress                # + ESM-only packages and the Vite/HMR scenario
```

```bash
node tests/e2e/run.mjs --templates             # every demo starter; --examples runs examples/*/
```

```bash
cd crates/owc-proxy && cargo test && node test/smoke.mjs http://127.0.0.1:8787
```

## Deploying

* **Static hosting**: serve `dist/web` (or `packages/openwebcontainer/dist` in your own app) with
  the COOP/COEP headers above. Without a proxy, outbound requests only work for CORS-enabled
  endpoints and npm talks to `registry.npmjs.org` directly.
* **Cloudflare (recommended)**: `cd crates/owc-proxy && wrangler deploy` publishes the demo *and*
  the proxy on one origin (the client auto-detects `/__owc/health`). Set `ALLOWED_HOSTS` in
  production — an open proxy is abusable.

## API

```ts
WebContainer.boot(options?: { workdirName?, proxyUrl?, npmRegistry?, env?, relay?, serviceWorkerUrl?, runtimeUrl?, wasmUrl? })
wc.mount(tree | snapshot, { mountPoint? })
wc.spawn(cmd, args?, { cwd?, env?, terminal?: { cols, rows }, output? }) → { pid, output, input, exit, kill(), resize() }
wc.fs.readFile / writeFile / readdir / mkdir / rm / rename / watch (+ stat / exists)
wc.export(path, { format: 'json' | 'binary', excludes })
wc.on('server-ready' | 'port' | 'error' | 'xdg-open', listener) → unsubscribe
wc.setPreviewScript(src), wc.previewUrl(port), wc.stats(), wc.teardown()
```

Full types: [`packages/openwebcontainer/src/index.d.ts`](packages/openwebcontainer/src/index.d.ts).

## Repository layout

```
crates/owc-core      kernel, VFS, shell, coreutils, npm, resolver, module server (Rust)
crates/owc-jsmod     JS module lexer: ESM rewriting + CJS export detection (Rust, no deps)
crates/owc-wasm      wasm-bindgen bindings (kernel + crypto/zlib primitives)
crates/owc-proxy     Cloudflare Worker in Rust: proxy, npm mirror, TCP relay, static hosting
packages/openwebcontainer
  src/index.js       public API + host (workers, SAB syscalls, SW bridge)
  src/sw.js          Service Worker: module serving, previews, preview runtime, WS relay
  src/runtime/       worker runtime: syscalls, process, loader, timers, stdio
  src/node/          Node.js builtin modules
examples/            small single-purpose examples of the API (served at /examples/)
examples/demo        demo IDE (terminal, editor, preview); starters in examples/demo/templates/
tests/e2e            Playwright end-to-end tests
docs/                analysis & architecture
```

## Contributing & releases

See [CONTRIBUTING.md](CONTRIBUTING.md): Conventional Commit PR titles, the CI checks, and how
release-please versions, tags, deploys (Cloudflare) and publishes (npm) each release.

## License

MIT. This project is an independent, clean-room implementation and is not affiliated with
StackBlitz. "WebContainers" is a trademark of StackBlitz, Inc.
