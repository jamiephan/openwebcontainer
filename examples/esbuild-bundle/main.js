// A build step in the browser: install esbuild from npm, bundle a small app (npm dependency
// included, tree-shaken and minified), then load the output from the container's file system into
// an iframe. The app's files are the tabs next to this one.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));
const text = async (file) => (await fetch(file)).text();

async function run(wc, cmd, args) {
  log(`$ ${cmd} ${args.join(' ')}\n`, 'step');
  const proc = await wc.spawn(cmd, args);
  proc.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  if ((await proc.exit) !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

try {
  const wc = await WebContainer.boot();
  await wc.mount({
    'package.json': {
      file: { contents: JSON.stringify({ name: 'esbuild-example', private: true, type: 'module', scripts: { build: 'node build.mjs' }, dependencies: { 'lodash-es': '^4.18.1' }, devDependencies: { esbuild: '^0.28.2' } }, null, 2) },
    },
    'build.mjs': { file: { contents: await text('build.mjs') } },
    src: { directory: { 'app.js': { file: { contents: await text('app.js') } }, 'greeting.js': { file: { contents: await text('greeting.js') } } } },
  });
  await run(wc, 'npm', ['install']);
  await run(wc, 'npm', ['run', 'build']);

  // The bundle is a file in the container: read it and run it in an iframe.
  const bundle = await wc.fs.readFile('dist/app.js', 'utf-8');
  log(`dist/app.js: ${bundle.length} bytes\n`, 'ok');
  const frame = $('preview');
  frame.srcdoc = `<!doctype html><style>body{font:16px system-ui;margin:1.5rem}</style>
<label>Name: <input placeholder="world"></label><p><output></output></p>
<script type="module">${bundle.replace(/<\/script/gi, '<\\/script')}<\/script>`;
  await new Promise((resolve) => (frame.onload = resolve));
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => (frame.contentDocument?.body?.dataset.ready ? resolve() : Date.now() - t0 > 10000 ? reject(new Error('bundle did not run')) : setTimeout(poll, 50));
    poll();
  });
  log(`the bundle ran: "${frame.contentDocument.querySelector('output').textContent}"\n`, 'ok');
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
