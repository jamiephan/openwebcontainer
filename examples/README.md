# Examples

| Example | Shows |
|---|---|
| [`hello-node`](hello-node/main.js) | `WebContainer.boot()`, `mount()`, `spawn('node')`, streaming output, exit codes |
| [`languages`](languages/main.js) | `boot({ languages })` with Python, Ruby, PHP and Java, sharing files and pipes |
| [`express-preview`](express-preview/main.js) | `npm install`, a long-running server, `port` / `server-ready` events, preview iframe, `fetch()` to the server from the page |
| [`terminal`](terminal/main.js) | an interactive `jsh` shell on a pseudo terminal (`terminal: { cols, rows }`, `resize()`) with xterm.js |
| [`filesystem`](filesystem/main.js) | `wc.fs` (`writeFile`, `readFile`, `readdir`, `mkdir`, `rename`, `rm`, `stat`, `exists`, `watch`), `export()` as JSON and binary, `mount(…, { mountPoint })` |
| [`processes`](processes/main.js) | `env` / `cwd`, writing to stdin and closing it, shell pipelines, `child_process` inside Node, `kill('SIGTERM')`, exit codes |
| [`vite-hmr`](vite-hmr/main.js) | a Vite dev server, editing files from the page, hot module replacement over the tunnelled WebSocket |
| [`code-runner`](code-runner/main.js) | a code playground: run the editor's program, stream its output, type into its stdin, stop it with `kill()` |
| [`websocket`](websocket/main.js) | a `ws` server and two preview iframes as chat clients (WebSockets tunnelled to the container) |
| [`typescript`](typescript/main.js) | `node app.ts` (type stripping, no build step) and `tsc` from npm for type-checking |
| [`esbuild-bundle`](esbuild-bundle/main.js) | esbuild's JS API (installed as `esbuild-wasm`): bundle an app with an npm dependency, run the output in an iframe |
| [`prettier`](prettier/main.js) | an npm CLI on text from the page: `prettier --stdin-filepath` over stdin/stdout |
| [`node-test`](node-test/main.js) | `node --test` (Node's built-in test runner) and its summary |
| [`sqlite`](sqlite/main.js) | `node:sqlite` with a database file in the container, queried from the page |
| [`worker-threads`](worker-threads/main.js) | CPU-bound work split across `worker_threads` (each one a Web Worker), timed with 1…N threads |
| [`upload-download`](upload-download/main.js) | files from the user's computer into the container (`mount()`), back out with `fs.readFile()` or as a `tar -czf` archive |
| [`persistence`](persistence/main.js) | keeping a project across reloads: `export({ format: 'binary' })` into IndexedDB, `mount()` on the next visit |
| [`demo`](demo/) | the full demo IDE (Monaco, file tree, terminal tabs, preview) with framework starters in [`demo/templates/`](demo/templates/) |

Each example is an `index.html` and a `main.js` that imports `@openwebcontainer/*` the same way an
app using the npm package does. Code that runs inside the container is kept in its own files next
to them (`server.js`, `query.mjs`, …), which `main.js` fetches and mounts. Each page shows its
source files next to the running example ([`code-view.js`](code-view.js); the build writes them to
`<name>/sources.json`). They run on the live demo at
<https://owc-demo.jamiephan.net/examples/>. Locally, `npm run build` bundles
them into `dist/web/examples/<name>/` (the imports point at the built packages, `/openwebcontainer.js` and
`/lang/<name>/index.js`),
and `npm run dev` serves them at <http://127.0.0.1:8787/examples/>.

To use an example in your own project:

1. Run `npm install @openwebcontainer/nodejs`.
2. Copy `main.js` and the files it fetches (if any) into your project.
3. Serve the page cross-origin isolated, with the package's static assets reachable. See
   [hosting requirements](../README.md#hosting-requirements).

## Demo templates

Each starter is a plain project folder in [`demo/templates/<key>/`](demo/templates/). Its
label, start command and e2e expectation are in [`demo/templates.js`](demo/templates.js).

- **Source:** each framework starter is the output of that framework's own scaffolding CLI (the
  `source` field records the command). It keeps only the changes the container needs. For
  example, Next.js runs webpack because Turbopack has no WebAssembly build.
- **`.gitignore` files** are stored as `_gitignore`, so they don't apply to this repository.
- **Build:** each folder is packed into `dist/web/templates/<key>.json`. The demo fetches that
  file when you pick the template.

To add or refresh a starter:

1. Run its generator into a temporary folder.
2. Copy the files into `demo/templates/<key>/`.
3. Rename `.gitignore` to `_gitignore`.
4. Re-apply the changes noted in `templates.js`, or add an entry there for a new starter.
5. Run `node tests/e2e/run.mjs --templates --only <key>`.
