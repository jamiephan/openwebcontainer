// npm install + a real HTTP server: the `server-ready` event gives a URL (served by the Service
// Worker) that works in an iframe, a new tab, or with fetch().
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

const files = {
  'package.json': {
    file: { contents: JSON.stringify({ name: 'express-example', private: true, scripts: { start: 'node server.js' }, dependencies: { express: '^4.21.0' } }, null, 2) },
  },
  'server.js': {
    file: {
      contents: `
const express = require('express');
const app = express();
let visits = 0;
app.get('/', (req, res) => res.send(\`<h1>Hello from Express</h1><p>visits: \${++visits} · <a href="/api/time">/api/time</a></p>\`));
app.get('/api/time', (req, res) => res.json({ now: new Date().toISOString(), node: process.version }));
app.listen(3000, () => console.log('listening on :3000'));
`,
    },
  },
};

/** Run a command to completion, streaming its output into the log. */
async function run(wc, cmd, args) {
  log(`$ ${cmd} ${args.join(' ')}\n`, 'step');
  const proc = await wc.spawn(cmd, args);
  proc.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  const code = await proc.exit;
  if (code !== 0) throw new Error(`${cmd} exited with ${code}`);
}

try {
  const wc = await WebContainer.boot();
  await wc.mount(files);

  // `port` fires for every listen()/close(); `server-ready` once a port accepts connections.
  wc.on('port', (port, type, url) => log(`port ${port} ${type} ${url}\n`, 'step'));
  const ready = new Promise((resolve) => wc.on('server-ready', (port, url) => resolve(url)));

  await run(wc, 'npm', ['install']); // registry traffic goes through the proxy when there is one
  log('$ npm start\n', 'step');
  const server = await wc.spawn('npm', ['start']); // long-running: don't await exit
  server.output.pipeTo(new WritableStream({ write: (d) => log(d) }));

  const url = await ready;
  $('preview').src = url;
  Object.assign($('open'), { href: url, hidden: false });

  // The preview URL is a normal same-origin URL, so the page itself can call the server too.
  const api = await (await fetch(new URL('api/time', url))).json();
  log(`fetch(/api/time) from the page → ${JSON.stringify(api)}\n`, 'ok');
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
