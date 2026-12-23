# @openwebcontainer/nodejs

[![npm version](https://img.shields.io/npm/v/@openwebcontainer/nodejs)](https://www.npmjs.com/package/@openwebcontainer/nodejs)
[![npm downloads](https://img.shields.io/npm/dm/@openwebcontainer/nodejs)](https://www.npmjs.com/package/@openwebcontainer/nodejs)
[![CI](https://img.shields.io/github/actions/workflow/status/jamiephan/openwebcontainer/ci.yml?branch=main&label=CI)](https://github.com/jamiephan/openwebcontainer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/@openwebcontainer/nodejs)](https://github.com/jamiephan/openwebcontainer/blob/main/LICENSE)

Run Node.js programs, `npm install`, a shell and real dev servers inside a browser tab. The
kernel is written in Rust and compiled to WebAssembly, and the API is compatible with the core
of [`@webcontainer/api`](https://webcontainers.io). It emulates Node.js 26.14.0.

**Live demo:** <https://openwebcontainer-demo.jamiephan.workers.dev> ·
**Docs:** [README](https://github.com/jamiephan/openwebcontainer#readme) (API reference),
[Node.js compatibility](https://github.com/jamiephan/openwebcontainer/blob/main/docs/NODE_COMPAT.md),
[architecture](https://github.com/jamiephan/openwebcontainer/blob/main/docs/ARCHITECTURE.md)

```bash
npm install @openwebcontainer/nodejs
```

```js
import { WebContainer } from '@openwebcontainer/nodejs';

const wc = await WebContainer.boot();
await wc.mount({
  'package.json': { file: { contents: '{"dependencies":{"express":"^4"}}' } },
  'index.js': { file: { contents: `require('express')().get('/', (q, s) => s.send('hi')).listen(3000)` } },
});

const install = await wc.spawn('npm', ['install']);
install.output.pipeTo(new WritableStream({ write: (chunk) => console.log(chunk) }));
await install.exit;

wc.on('server-ready', (port, url) => (document.querySelector('iframe').src = url));
await wc.spawn('node', ['index.js']);
```

Python, Ruby, PHP and Java are separate packages, passed to `boot({ languages: [python()] })`: see
[Packages](https://github.com/jamiephan/openwebcontainer#packages). This package was called
`openwebcontainer` before.

## Requirements

1. **Cross-origin isolation.** Serve the page with
   `Cross-Origin-Opener-Policy: same-origin` and
   `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`).
2. **Service Worker scope.** `owc-sw.js` must control the page. Serve it from `/`, or send
   `Service-Worker-Allowed: /` with it.
3. **Static assets.** `owc-sw.js`, `owc-kernel.js`, `owc-runtime.js`, `owc_wasm_bg.wasm` and `owc-sqlite3.wasm`
   from `dist/` are loaded relative to `openwebcontainer.js`. If your bundler re-bundles the
   package, copy those files to your public folder and pass their URLs:

   ```js
   await WebContainer.boot({
     serviceWorkerUrl: '/owc-sw.js',
     kernelUrl: '/owc-kernel.js',
     runtimeUrl: '/owc-runtime.js',
     wasmUrl: '/owc_wasm_bg.wasm',
     sqliteWasmUrl: '/owc-sqlite3.wasm',
   });
   ```

4. **Optional proxy.** For outbound HTTP to non-CORS hosts and for raw TCP, deploy
   [owc-proxy](https://github.com/jamiephan/openwebcontainer/blob/main/crates/owc-proxy/README.md)
   and pass `proxyUrl` (it is auto-detected at `/__owc/health` on the same origin).

For full setup details, every boot option, the `fs` and process APIs, and events, see the
[main README](https://github.com/jamiephan/openwebcontainer#readme).

## License

MIT. OpenWebContainer is not affiliated with StackBlitz. "WebContainers" is a trademark of
StackBlitz, Inc.
