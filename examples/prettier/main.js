// Run an npm CLI on text from the page: install Prettier once, then format the editor's code by
// piping it into `prettier --stdin-filepath` and reading the result from stdout.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

let wc;

/** Format `code` as if it were in a file called `filename` (the extension picks the parser). */
async function format(code, filename) {
  const proc = await wc.spawn('npx', ['prettier', '--stdin-filepath', filename]);
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
  const stdin = proc.input.getWriter();
  await stdin.write(code);
  await stdin.close();
  if ((await proc.exit) !== 0) throw new Error(out.trim());
  return out;
}

async function formatEditor() {
  const t0 = performance.now();
  const filename = `input.${$('lang').value}`;
  try {
    $('editor').value = await format($('editor').value, filename);
    log(`formatted ${filename} in ${Math.round(performance.now() - t0)} ms\n`, 'ok');
  } catch (e) {
    log(`${e.message}\n`, 'err');
    throw e;
  }
}

$('format').onclick = () => formatEditor().catch(() => {});

try {
  wc = await WebContainer.boot();
  // Options a project would keep in .prettierrc: Prettier finds it next to the "file".
  await wc.mount({
    'package.json': { file: { contents: JSON.stringify({ name: 'prettier-example', private: true, devDependencies: { prettier: '^3.10.2' } }, null, 2) } },
    '.prettierrc': { file: { contents: JSON.stringify({ singleQuote: true, printWidth: 80 }) } },
  });
  log('$ npm install\n', 'step');
  const install = await wc.spawn('npm', ['install']);
  install.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  if ((await install.exit) !== 0) throw new Error('npm install failed');
  $('format').disabled = false;
  await formatEditor();
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
