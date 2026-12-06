# Examples

| Example | Shows |
|---|---|
| [`hello-node`](hello-node/main.js) | `WebContainer.boot()`, `mount()`, `spawn('node')`, streaming output, exit codes |
| [`express-preview`](express-preview/main.js) | `npm install`, a long-running server, `port` / `server-ready` events, preview iframe, `fetch()` to the server from the page |
| [`terminal`](terminal/main.js) | an interactive `jsh` shell on a pseudo terminal (`terminal: { cols, rows }`, `resize()`) with xterm.js |
| [`filesystem`](filesystem/main.js) | `wc.fs` (`writeFile`, `readFile`, `readdir`, `mkdir`, `rename`, `rm`, `stat`, `exists`, `watch`), `export()` as JSON and binary, `mount(…, { mountPoint })` |
| [`processes`](processes/main.js) | `env` / `cwd`, writing to stdin and closing it, shell pipelines, `child_process` inside Node, `kill('SIGTERM')`, exit codes |
| [`vite-hmr`](vite-hmr/main.js) | a Vite dev server, editing files from the page, hot module replacement over the tunnelled WebSocket |
| [`demo`](demo/) | the full demo IDE (Monaco, file tree, terminal tabs, preview) with framework starters in [`demo/templates/`](demo/templates/) |

Each example is an `index.html` and a `main.js` that imports `openwebcontainer` like an app using
the npm package would. `npm run build` bundles them into `dist/web/examples/<name>/` (the import
is pointed at the built `/openwebcontainer.js`), and `npm run dev` serves them at
<http://127.0.0.1:8787/examples/>.

To use one in your own project, copy `main.js`, `npm install openwebcontainer`, and serve the
page cross-origin isolated with `owc-sw.js` reachable (see the [main README](../README.md#requirements)).

## Demo templates

The demo's starters live in [`demo/templates/<key>/`](demo/templates/) as plain project folders;
their labels, start commands and e2e expectations are in [`demo/templates.js`](demo/templates.js).
The framework starters are the output of each framework's own scaffolding CLI (the `source` field
records the command), with as few changes as the container needs (for example, Next.js runs
webpack because Turbopack has no WebAssembly build). `.gitignore` files are stored as
`_gitignore` so they don't apply to this repository; the build packs each folder into
`dist/web/templates/<key>.json`, which the demo fetches when you pick a template.

To refresh a starter, re-run its generator into a temporary folder, copy the files over, rename
`.gitignore` to `_gitignore` and re-apply the changes noted in `templates.js`. Then run
`node tests/e2e/run.mjs --templates --only <key>`.
