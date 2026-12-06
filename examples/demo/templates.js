const file = (contents) => ({ file: { contents } });
const json = (o) => JSON.stringify(o, null, 2) + '\n';

export const templates = {
  express: {
    open: 'index.js',
    command: 'npm install && npm start',
    files: {
      'package.json': file(json({ name: 'express-demo', version: '1.0.0', private: true, scripts: { start: 'node index.js' }, dependencies: { express: '^4.21.0' } })),
      'index.js': file(`const express = require('express');
const os = require('os');

const app = express();
let hits = 0;

app.get('/', (req, res) => {
  hits++;
  res.send(\`<!doctype html>
<style>body{font:16px system-ui;margin:3rem;color:#222}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>Hello from Express 👋</h1>
<p>This server runs <b>inside your browser</b> on OpenWebContainer.</p>
<p>Node <code>\${process.version}</code> on <code>\${os.platform()}/\${os.arch()}</code> · visits: <b>\${hits}</b></p>
<p><a href="/api/time">/api/time</a> · edit <code>index.js</code>, save, then run <code>npm start</code> again.</p>\`);
});

app.get('/api/time', (req, res) => res.json({ now: new Date().toISOString(), uptime: process.uptime() }));

app.listen(3000, () => console.log('Express listening on http://localhost:3000'));
`),
    },
  },
  vite: {
    open: 'main.js',
    command: 'npm install && npm run dev',
    files: {
      'package.json': file(json({ name: 'vite-demo', version: '1.0.0', private: true, type: 'module', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^5.4.0' } })),
      'index.html': file(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Vite in OpenWebContainer</title><link rel="stylesheet" href="/style.css" /></head>
  <body>
    <div id="app"></div>
    <script type="module" src="/main.js"></script>
  </body>
</html>
`),
      'style.css': file('body { font: 18px system-ui; margin: 3rem; color: #213547 }\nbutton { font-size: 16px; padding: .4em 1em }\n'),
      'main.js': file(`import { counter } from './counter.js';

document.querySelector('#app').innerHTML = \`
  <h1>Vite + HMR ⚡</h1>
  <p>Edit <code>main.js</code> or <code>style.css</code> and save — the page updates instantly.</p>
  <button id="count"></button>
\`;
counter(document.querySelector('#count'));
`),
      'counter.js': file(`export function counter(el) {
  let n = 0;
  const render = () => (el.textContent = \`count is \${n}\`);
  el.addEventListener('click', () => { n++; render(); });
  render();
}
`),
    },
  },
  node: {
    open: 'index.mjs',
    command: 'node index.mjs',
    files: {
      'index.mjs': file(`import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

console.log('Hello from Node', process.version, 'in', process.cwd());
for (const f of await readdir('.')) {
  const hash = createHash('sha256').update(await readFile(f)).digest('hex').slice(0, 12);
  console.log(' -', f, hash);
}
await sleep(300);
console.log({ argv: process.argv, platform: process.platform, memory: process.memoryUsage().heapUsed > 0 });
`),
      'README.md': file('# Plain Node.js\n\nRun `node index.mjs`, `node` (REPL) or `npm init -y && npm i lodash`.\n'),
    },
  },
};
