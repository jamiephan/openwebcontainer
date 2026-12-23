// A dev server with hot module replacement. Vite's HMR WebSocket is tunnelled through the
// Service Worker, and file changes made from the page trigger the same file watchers an editor
// save would.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

const colors = ['#3e7bfa', '#e5534b', '#57ab5a', '#c69026'];
const files = {
  'package.json': { file: { contents: JSON.stringify({ name: 'vite-hmr', private: true, type: 'module', scripts: { dev: 'vite' }, devDependencies: { vite: '^8.4.0' } }, null, 2) } },
  'index.html': { file: { contents: '<!doctype html>\n<h1 id="msg"></h1>\n<p>loaded at <span id="t"></span></p>\n<script type="module" src="/main.js"></script>\n' } },
  'main.js': {
    file: {
      contents: `import './style.css';
import { message } from './message.js';

document.getElementById('t').textContent = new Date().toLocaleTimeString();
const render = (m) => (document.getElementById('msg').textContent = m);
render(message);
// accept updates to message.js without a full reload
if (import.meta.hot) import.meta.hot.accept('./message.js', (mod) => render(mod.message));
`,
    },
  },
  'message.js': { file: { contents: "export const message = 'Hello from Vite';\n" } },
  'style.css': { file: { contents: `body { font: 18px system-ui; margin: 2rem; color: ${colors[0]}; }\n` } },
};

/** Resolve when `predicate(iframeDocument)` is true. */
const waitForPreview = (predicate, ms = 30000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => {
      const doc = $('preview').contentDocument;
      if (doc && predicate(doc)) resolve(doc);
      else if (Date.now() - t0 > ms) reject(new Error('timed out waiting for the preview'));
      else setTimeout(poll, 200);
    };
    poll();
  });

try {
  const wc = await WebContainer.boot();
  await wc.mount(files);

  log('$ npm install\n', 'step');
  const install = await wc.spawn('npm', ['install']);
  install.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  if ((await install.exit) !== 0) throw new Error('npm install failed');

  log('$ npm run dev\n', 'step');
  const ready = new Promise((resolve) => wc.on('server-ready', (port, url) => resolve(url)));
  const dev = await wc.spawn('npm', ['run', 'dev']);
  dev.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  $('preview').src = await ready;
  await waitForPreview((doc) => doc.getElementById('msg')?.textContent === 'Hello from Vite');
  // a marker on the iframe's window: if it survives an edit, the page was hot-updated, not reloaded
  $('preview').contentWindow.__notReloaded = true;

  let n = 0;
  $('edit').onclick = () => wc.fs.writeFile('style.css', `body { font: 18px system-ui; margin: 2rem; color: ${colors[++n % colors.length]}; }\n`);
  let m = 0;
  $('edit-js').onclick = () => wc.fs.writeFile('message.js', `export const message = 'Edited from the page (${++m})';\n`);
  $('edit').disabled = $('edit-js').disabled = false;

  // do one edit automatically and check it arrived via HMR
  await $('edit-js').onclick();
  await waitForPreview((doc) => doc.getElementById('msg')?.textContent === 'Edited from the page (1)');
  const hot = $('preview').contentWindow.__notReloaded === true;
  log(hot ? '\n✔ message.js was hot-updated without a reload\n' : '\n✘ the page reloaded instead of hot-updating\n', hot ? 'ok' : 'err');
  document.body.dataset.status = hot ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
