# OpenWebContainer

[![npm version](https://img.shields.io/npm/v/@openwebcontainer/nodejs)](https://www.npmjs.com/package/@openwebcontainer/nodejs)
[![npm downloads](https://img.shields.io/npm/dm/@openwebcontainer/nodejs)](https://www.npmjs.com/package/@openwebcontainer/nodejs)
[![CI](https://img.shields.io/github/actions/workflow/status/jamiephan/openwebcontainer/ci.yml?branch=main&label=CI)](https://github.com/jamiephan/openwebcontainer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/@openwebcontainer/nodejs)](LICENSE)
[![Node.js emulated](https://img.shields.io/badge/emulates-Node.js%2026.14.0-339933?logo=nodedotjs&logoColor=white)](docs/NODE_COMPAT.md)
[![npm unpacked size](https://img.shields.io/npm/unpacked-size/@openwebcontainer/nodejs)](https://www.npmjs.com/package/@openwebcontainer/nodejs)

OpenWebContainer runs Node.js programs, `npm install`, a shell and real dev servers inside a
browser tab, and Python, Ruby, PHP and Java programs next to them. The kernel is written in Rust and compiled to WebAssembly, and the public API is
compatible with the core of [`@webcontainer/api`](https://webcontainers.io).

**Live demo:** <https://owc-demo.jamiephan.net> (deployed from `main`)

- [Node.js compatibility matrix](docs/NODE_COMPAT.md): per-module status against Node 26.14.0
- [Architecture](docs/ARCHITECTURE.md): kernel, syscalls, module loading, networking, npm
- [How WebContainers work](docs/ANALYSIS.md): background, and how each piece maps to this project
- [Proxy worker](crates/owc-proxy/README.md): CORS proxy, npm mirror and TCP relay on Cloudflare
- [Examples](examples/README.md): small single-purpose examples of the API

## Install

```bash
npm install @openwebcontainer/nodejs
```

The package is an ES module with TypeScript types. Its `dist/` folder contains:

| File | Role |
|---|---|
| `openwebcontainer.js` | The API you import (`WebContainer`). |
| `owc-kernel.js` | Dedicated worker that runs the kernel, so heavy kernel work never blocks the page. |
| `owc-sw.js` | Service Worker: serves ES modules to processes and proxies preview requests. |
| `owc-runtime.js` | Module worker that every Node process and thread runs in. |
| `owc_wasm_bg.wasm` | The Rust kernel (VFS, processes, shell, npm, network). |
| `owc-sqlite3.wasm` | SQLite for `node:sqlite`. It is only fetched when a process opens a database. |

Each file is also exported as a subpath (`@openwebcontainer/nodejs/owc-sw.js` and so on), so a bundler
can resolve it.

## Packages

| Package | Adds |
|---|---|
| [`@openwebcontainer/nodejs`](packages/nodejs) | The container itself: `WebContainer`, the kernel, shell, Node.js and npm. Always needed. |
| [`@openwebcontainer/python`](packages/python) | `python`, `pip` |
| [`@openwebcontainer/ruby`](packages/ruby) | `ruby`, `gem` |
| [`@openwebcontainer/php`](packages/php) | `php`, including `php -S` |
| [`@openwebcontainer/java`](packages/java) | `java`, `javac` |

Each language's README lists what works and what does not. They were built for a browser, so none of
them is complete. To add languages, pass them to `boot()`:

```js
import { WebContainer } from '@openwebcontainer/nodejs';
import { python } from '@openwebcontainer/python';

const wc = await WebContainer.boot({ languages: [python()] });
await wc.spawn('python', ['-c', 'print("hi")']);
```

A language's runtime is downloaded when one of its commands first runs, so booting stays as fast as
without it. Programs in every language share the file system, pipes and virtual network, and their
servers show up in `server-ready` like Node's do.

**Migrating from `openwebcontainer`:** that package is now `@openwebcontainer/nodejs`. The API and the
file names in `dist/` are the same; only the import changes.

## Quick start

```js
import { WebContainer } from '@openwebcontainer/nodejs';

// One container per page. boot() registers the Service Worker and loads the kernel.
const wc = await WebContainer.boot();

await wc.mount({
  'package.json': {
    file: { contents: JSON.stringify({ dependencies: { express: '^4' }, scripts: { start: 'node index.js' } }) },
  },
  'index.js': {
    file: { contents: `require('express')().get('/', (req, res) => res.send('hi')).listen(3000);` },
  },
});

const install = await wc.spawn('npm', ['install']);
install.output.pipeTo(new WritableStream({ write: (chunk) => console.log(chunk) }));
if ((await install.exit) !== 0) throw new Error('npm install failed');

// server-ready fires once a port has been listening for a moment. The URL is same-origin.
wc.on('server-ready', (port, url) => {
  document.querySelector('iframe').src = url;
});
await wc.spawn('npm', ['start']); // long-running, so don't await exit
```

## Hosting requirements

### 1. Cross-origin isolation

`SharedArrayBuffer` is required, so the page must be cross-origin isolated. Without it,
`boot()` throws.

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp        # or: credentialless
```

With `require-corp`, cross-origin resources on the page (images, scripts, fonts) need
`Cross-Origin-Resource-Policy` or CORS. `credentialless` is more permissive, but Safari does
not support it.

For the Vite dev server:

```js
// vite.config.js
export default {
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
};
```

On Cloudflare Pages/Workers static assets or Netlify, use a `_headers` file:

```
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
```

### 2. Service Worker scope

By default the Service Worker is registered with scope `/`, and it must control the page that
calls `boot()`. Either serve `owc-sw.js` from the site root, or send this header with
`owc-sw.js`:

```
Service-Worker-Allowed: /
```

You can also set `serviceWorkerScope` to a narrower path that still contains the page.
Previews are then served under `<scope>/__owc/p/<id>-<port>/`. On the very first visit, `boot()`
waits for the new worker to take control of the page.

### 3. Static assets

`boot()` resolves `owc-sw.js`, `owc-kernel.js`, `owc-runtime.js`, `owc_wasm_bg.wasm` and `owc-sqlite3.wasm`
relative to the URL of `openwebcontainer.js` (`import.meta.url`). If you serve
`node_modules/@openwebcontainer/nodejs/dist/` as-is and import `openwebcontainer.js` from there, no
options are needed.

When a bundler (Vite, webpack, …) re-bundles `openwebcontainer.js`, `import.meta.url` no
longer points at `dist/`. Copy the five assets to a static folder and pass their URLs:

```bash
cp node_modules/@openwebcontainer/nodejs/dist/{owc-sw.js,owc-kernel.js,owc-runtime.js,owc_wasm_bg.wasm,owc-sqlite3.wasm} public/
```

```js
const wc = await WebContainer.boot({
  serviceWorkerUrl: '/owc-sw.js',
  kernelUrl: '/owc-kernel.js',
  runtimeUrl: '/owc-runtime.js',
  wasmUrl: '/owc_wasm_bg.wasm',
  sqliteWasmUrl: '/owc-sqlite3.wasm',
});
```

`owc-sw.js`, `owc-kernel.js` and `owc-runtime.js` must be same-origin, because browsers do not allow Service
Workers or module workers from another origin. Serve `owc-sw.js` with `Cache-Control: no-cache`
so that updates reach users.

### 4. Outbound network (optional)

Processes can always reach servers inside the container (`localhost:<port>`). For the outside
world:

- **Without a proxy:** `fetch`/`http` only work for CORS-enabled endpoints, raw TCP is
  unavailable, and npm talks to `https://registry.npmjs.org` directly (it sends CORS headers).
- **With [owc-proxy](#proxy-worker-owc-proxy):** any HTTP(S) URL (subject to its allow-list),
  raw TCP/TLS over a WebSocket relay, and an edge-cached npm mirror. `boot()` auto-detects a
  proxy at `/__owc/health` on the page's origin. Otherwise, pass `proxyUrl`.

Browser support: current Chrome/Edge and Firefox, and Safari 16.4+ (module workers, Service
Workers, `SharedArrayBuffer`).

## API reference

The full types are in [`packages/nodejs/src/index.d.ts`](packages/nodejs/src/index.d.ts),
which ships as `dist/index.d.ts`. Members marked *OWC* are extensions that `@webcontainer/api`
does not have.

### `WebContainer.boot(options?) → Promise<WebContainer>`

Only one instance can exist per page. A second `boot()` throws until `teardown()` is called.

| Option | Default | Description |
|---|---|---|
| `workdirName` | `'project'` | The working directory is `/home/<workdirName>` (`wc.workdir`). |
| `proxyUrl` | auto-detect | Base URL of an owc-proxy, e.g. `'/__owc'` or `'https://my-proxy.workers.dev/__owc'`. `undefined` probes `/__owc/health` on the page origin. `null` disables the proxy. |
| `npmRegistry` | `${proxyUrl}/npm`, else `https://registry.npmjs.org` | Registry used by `npm`/`npx`. |
| `relay` | `true` | Allows raw TCP (`net`/`tls` to external hosts) through the proxy relay. |
| `env` | — | Extra environment variables for every process. |
| `serviceWorkerUrl` | `./owc-sw.js` | URL of the Service Worker, resolved relative to `openwebcontainer.js`. |
| `serviceWorkerScope` | `'/'` | Scope the Service Worker is registered with. |
| `kernelUrl` | `./owc-kernel.js` | URL of the kernel worker. |
| `runtimeUrl` | `./owc-runtime.js` | URL of the process worker runtime. |
| `wasmUrl` | `./owc_wasm_bg.wasm` | URL of the kernel. |
| `sqliteWasmUrl` | `./owc-sqlite3.wasm` | URL of the SQLite build, fetched the first time `node:sqlite` opens a database. |
| `typescript` | enabled | Type stripping for `.ts`/`.mts`/`.cts`, as in Node 26. Node's stripper (amaro) is loaded from the project's `node_modules`, or from `{ amaroUrl }` (default: jsDelivr). Set to `false` to disable. |

`boot()` rejects if the page is not cross-origin isolated, if Service Workers are unavailable,
or if the Service Worker does not take control of the page.

### File system: `mount`, `export`, `wc.fs`

```ts
wc.mount(tree: FileSystemTree | Uint8Array | ArrayBuffer, options?: { mountPoint?: string }): Promise<void>
wc.export(path?: string, options?: { format?: 'json' | 'binary'; excludes?: string[] }): Promise<FileSystemTree | Uint8Array>
```

A `FileSystemTree` uses the same shape as `@webcontainer/api`:
`{ name: { file: { contents: string | Uint8Array } } | { file: { symlink: string } } | { directory: FileSystemTree } }`.
`export(path, { format: 'binary' })` returns a snapshot that `mount()` accepts. The `zip` format
is not supported. The file system lives in memory, so export a snapshot if you need to persist
a project across page loads.

| `wc.fs` method | Notes |
|---|---|
| `readFile(path, encoding?)` | Returns a `Uint8Array`, or a `string` when you pass an encoding. |
| `writeFile(path, data, options?)` | `data` is a `string` or `Uint8Array`. |
| `readdir(path, options?)` | Supports `withFileTypes` and `encoding: 'buffer'`. |
| `mkdir(path, { recursive? })` | |
| `rm(path, { recursive?, force? })` | |
| `rename(oldPath, newPath)` | |
| `watch(path, options?, listener?)` | `listener(event: 'rename' \| 'change', filename)`. Returns `{ close() }`. Pass `{ recursive: true }` to watch a subtree. |
| `stat(path)` *OWC* | Returns `{ size, mode, mtimeMs, type: 'file' \| 'dir' \| 'symlink', isFile(), isDirectory(), isSymbolicLink() }`. |
| `exists(path)` *OWC* | Returns `Promise<boolean>`. |

Relative paths are resolved against `wc.workdir`.

### Processes: `spawn`

```ts
wc.spawn(command: string, args?: string[], options?: SpawnOptions): Promise<WebContainerProcess>
```

`command` is looked up on `PATH` (`wc.path`). That covers `node`, `npm`, `npx`, `pnpm`/`yarn`
shims, the `jsh` shell, the coreutils/busybox-style applets, and anything npm linked into
`/home/.npm-global/bin`. To run a pipeline or a compound command, use
`spawn('jsh', ['-c', '…'])`. An unknown command does not throw: you get a process with `pid` -1
that exits with code 127.

| `SpawnOptions` | Description |
|---|---|
| `cwd` | Working directory. Defaults to `wc.workdir`. |
| `env` | Extra environment variables. |
| `terminal: { cols, rows }` | Attaches a pseudo terminal, which enables interactive shells, raw mode and colours. |
| `output: false` | Discards output. |

| `WebContainerProcess` | Description |
|---|---|
| `pid` | Process id. |
| `output` | `ReadableStream<string>` of stdout and stderr combined (or the terminal output). |
| `input` | `WritableStream<string \| Uint8Array>` for stdin or terminal input. Closing it sends EOF. |
| `exit` | `Promise<number>` that resolves with the exit code. |
| `kill(signal = 'SIGKILL')` | Signals the process's whole process group. |
| `resize({ cols, rows })` | Resizes the terminal. |

For an interactive terminal with xterm.js, see [`examples/terminal`](examples/terminal/main.js).

### Events: `on(event, listener) → unsubscribe`

| Event | Listener | When |
|---|---|---|
| `server-ready` | `(port, url)` | A port has stayed open for about 200 ms. `url` is the preview URL to load in an iframe, open in a tab, or `fetch()`. |
| `port` | `(port, 'open' \| 'close', url)` | A server starts or stops listening. |
| `error` | `({ message })` | A process worker crashed. |
| `xdg-open` | `(text)` | A program asked to open a URL (`xdg-open`/`open`). |

### Other members

| Member | Description |
|---|---|
| `wc.workdir` | Absolute path of the working directory, e.g. `/home/project`. |
| `wc.path` | Default `PATH`. |
| `wc.setPreviewScript(src, { type?, defer?, async? })` | Injects a `<script>` into every HTML document served to previews. |
| `wc.previewUrl(port)` *OWC* | Preview URL for a port, whether or not anything is listening on it. |
| `wc.stats()` *OWC* | Resolves with debug info: VFS bytes/inodes, the process list and the proxy URL. |
| `wc.teardown()` | Stops every process and frees the kernel. You can call `boot()` again afterwards. |

### Previews

A preview URL looks like `<origin><scope>/__owc/p/<container-id>-<port>/`. The Service Worker
turns requests for it into HTTP requests on the container's virtual network. It also
handles absolute paths (`/style.css`), redirects, streaming responses and WebSockets (Vite HMR
works). Previews share the host page's origin: to run untrusted code, host OpenWebContainer on
an origin of its own ([security model](docs/ARCHITECTURE.md#security-model)).

## What runs

| Area | Summary |
|---|---|
| Node.js | Emulates **v26.14.0**: CommonJS and native ESM (with `require(esm)`), TypeScript type stripping, `fs`, `http`/`https`/`net` (real HTTP/1.1 over virtual TCP), `child_process` (including `fork` with IPC and `execSync`), `worker_threads`, `node:wasi`, `node:sqlite`, `AsyncLocalStorage`, `crypto` hashes and `zlib` in Rust, and more. Per-module status: [NODE_COMPAT.md](docs/NODE_COMPAT.md). |
| npm | `npm install/ci/uninstall/run/exec/init/ls/view`, `npx`, `pnpm`/`yarn` shims. Supports lockfile v3, peer deps and integrity checks. Native packages are swapped for their WASM builds: `esbuild`, `rollup`, napi-rs `wasm32-wasi` bindings (Rolldown, Tailwind oxide, oxc) and `lightningcss-wasm`. |
| Shell | `jsh`: pipelines, redirections, heredocs, expansions, control flow, functions, job control, history and tab completion. Over 140 coreutils and busybox-style applets written in Rust (`grep`, `sed`, `awk`, `find`, `tar`, `gzip`, …). |
| Frameworks | The demo has more than 30 starter templates, generated with each framework's own scaffolding CLI where there is one: Next.js, Nuxt, SvelteKit, Astro, Angular, Vite (React/Vue/Svelte), Storybook, VitePress, Three.js, Fastify, Hono, Express, the Vercel AI SDK, LangChain, Prisma, TypeORM, Mongoose and more. CI installs and renders every one of them ([`examples/demo/templates/`](examples/demo/templates/)). |

**Not supported:** native addons and C/C++ builds (packages that have a WASM build work),
`cluster`, `dgram`, an HTTP/2 transport, crypto ciphers and signatures (partial),
`worker_threads.receiveMessageOnPort`, and git (a stub). See
[known limitations](docs/ARCHITECTURE.md#known-limitations--roadmap).

## Proxy worker (`owc-proxy`)

[`crates/owc-proxy`](crates/owc-proxy/README.md) is an optional Cloudflare Worker written in
Rust. It gives the container the network access that a cross-origin isolated page lacks, and
it can host the static site on the same origin.

| Endpoint | Purpose |
|---|---|
| `GET /__owc/health` | Returns `{ ok, name: 'owc-proxy', version, relay }`. `boot()` uses it to detect the proxy. |
| `ANY /__owc/proxy?url=…` | CORS proxy for outbound `fetch`/`http(s)`, with cookie and redirect handling. |
| `GET /__owc/npm/…` | npm registry mirror, cached at the edge (cache needs a custom domain, not `*.workers.dev`). |
| `GET /__owc/relay?host=&port=&tls=` | TCP/TLS over WebSocket, for `net.connect`/`tls.connect`. |

Configure it with `[vars]` in [`wrangler.toml`](crates/owc-proxy/wrangler.toml):

| Variable | Default | Description |
|---|---|---|
| `ALLOWED_HOSTS` | `""` (all hosts) | Comma-separated destination allow-list for `proxy` and `relay` (`example.com`, `*.example.com`, `*`). **Set it for any public deployment**, since an open proxy is abusable. It does not apply to the npm mirror. |
| `BLOCK_PRIVATE` | `true` | Rejects `localhost` and private, loopback and link-local IP literals. |
| `RELAY_ENABLED` | `true` | Set it to `false` to disable `/__owc/relay`. |
| `NPM_REGISTRY` | `https://registry.npmjs.org` | Upstream for `/__owc/npm`. |

To deploy your own (requires Rust with `wasm32-unknown-unknown`, and a Cloudflare account):

```bash
git clone https://github.com/jamiephan/openwebcontainer && cd openwebcontainer
npm ci && npm run build          # builds dist/web, which the Worker serves as static assets
cd crates/owc-proxy
npx wrangler login
npx wrangler deploy              # set ALLOWED_HOSTS first
```

This publishes the demo site and the proxy on one origin. To use the proxy from your own site
on a different origin, pass `proxyUrl: 'https://<worker>.workers.dev/__owc'` to `boot()`. The
proxy's responses already send `Access-Control-Allow-Origin: *` and
`Cross-Origin-Resource-Policy: cross-origin`. Endpoint details and security notes are in the
[proxy README](crates/owc-proxy/README.md).

## Contributing

To build from source, run the test suites, or learn how CI and releases work, see
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). OpenWebContainer is an independent, clean-room implementation and is not
affiliated with StackBlitz. "WebContainers" is a trademark of StackBlitz, Inc.
