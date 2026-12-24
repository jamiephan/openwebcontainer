// A code playground: write JavaScript in the page, run it with `node`, stream its output, type
// into its stdin, and stop it. Each run writes the editor's contents to a file and spawns a new
// process; Stop sends SIGTERM.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => {
  $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));
  $('log').scrollTop = $('log').scrollHeight;
};

let wc;
let proc = null; // the running process, if any
let stdin = null;

async function run() {
  if (proc) proc.kill();
  $('log').replaceChildren();
  await wc.fs.writeFile('main.mjs', $('editor').value);
  log('$ node main.mjs\n', 'step');
  const t0 = performance.now();
  const p = (proc = await wc.spawn('node', ['main.mjs']));
  stdin = p.input.getWriter();
  $('stop').disabled = $('send').disabled = false;
  p.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  const code = await p.exit;
  if (proc === p) {
    proc = stdin = null;
    $('stop').disabled = $('send').disabled = true;
  }
  log(`\nexited with code ${code} after ${Math.round(performance.now() - t0)} ms\n`, code === 0 ? 'ok' : 'err');
  return code;
}

$('run').onclick = () => run();
$('stop').onclick = () => proc?.kill('SIGTERM');
$('editor').onkeydown = (e) => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && run();
$('input').onsubmit = async (e) => {
  e.preventDefault();
  if (!stdin) return;
  const line = $('line').value;
  $('line').value = '';
  log(`${line}\n`, 'step'); // local echo: stdin is a pipe here, not a terminal
  await stdin.write(`${line}\n`);
};

try {
  wc = await WebContainer.boot();
  $('run').disabled = false;
  const code = await run();
  document.body.dataset.status = code === 0 ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
