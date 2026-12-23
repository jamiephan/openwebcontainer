// WebSockets to a server in the container: `ws` runs on port 3000, and the two iframes below are
// two clients of the same preview URL. A preview page's WebSocket to its own origin is tunnelled
// through the Service Worker to the container's virtual network.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));
const text = async (file) => (await fetch(file)).text();

/** Resolve when `predicate(frameDocument)` is true. */
function until(frame, predicate, ms = 20000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => {
      try {
        if (predicate(frame.contentDocument)) return resolve();
      } catch {}
      if (Date.now() - t0 > ms) reject(new Error('timed out waiting for the chat'));
      else setTimeout(poll, 100);
    };
    poll();
  });
}

try {
  const wc = await WebContainer.boot();
  await wc.mount({
    'package.json': { file: { contents: JSON.stringify({ name: 'ws-example', private: true, scripts: { start: 'node server.js' }, dependencies: { ws: '^8.23.1' } }, null, 2) } },
    'server.js': { file: { contents: await text('server.js') } },
    'chat.html': { file: { contents: await text('chat.html') } },
  });
  log('$ npm install\n', 'step');
  const install = await wc.spawn('npm', ['install']);
  install.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  if ((await install.exit) !== 0) throw new Error('npm install failed');

  const ready = new Promise((resolve) => wc.on('server-ready', (port, url) => port === 3000 && resolve(url)));
  log('$ npm start\n', 'step');
  const server = await wc.spawn('npm', ['start']);
  server.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  const url = await ready;

  // Two clients of the same server.
  const [a, b] = [$('alice'), $('bob')];
  a.src = b.src = url;
  const connected = (doc) => doc.getElementById('status').textContent.startsWith('connected');
  await Promise.all([until(a, connected), until(b, connected)]);
  log('both clients connected\n', 'ok');

  // Send from the first client (as if typed) and wait for the second to receive it.
  const form = a.contentDocument.querySelector('form');
  form.text.value = 'hello over a tunnelled WebSocket';
  form.requestSubmit();
  await until(b, (doc) => doc.getElementById('messages').textContent.includes('hello over a tunnelled WebSocket'));
  log('the message reached the other client\n', 'ok');
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
