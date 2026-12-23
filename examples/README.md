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
| [`demo`](demo/) | the full demo IDE (Monaco, file tree, terminal tabs, preview) with framework starters in [`demo/templates/`](demo/templates/) |

Each example is an `index.html` and a `main.js` that imports `@openwebcontainer/*` the same way an
app using the npm package does. They run on the live demo at
<https://openwebcontainer-demo.jamiephan.workers.dev/examples/>. Locally, `npm run build` bundles
them into `dist/web/examples/<name>/` (the imports point at the built packages, `/openwebcontainer.js` and `/lang/<name>/index.js`),
and `npm run dev` serves them at <http://127.0.0.1:8787/examples/>.

To use an example in your own project:

1. Run `npm install @openwebcontainer/nodejs`.
2. Copy `main.js` into your project.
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
