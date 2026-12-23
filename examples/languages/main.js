// Other languages next to Node.js: pass their packages to boot(), then spawn their commands.
import { WebContainer } from '@openwebcontainer/nodejs';
import { python } from '@openwebcontainer/python';
import { ruby } from '@openwebcontainer/ruby';
import { php } from '@openwebcontainer/php';
import { java } from '@openwebcontainer/java';

const logEl = document.getElementById('log');
const log = (text, cls = '') => logEl.append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

try {
  // Booting installs the commands but downloads nothing yet.
  const wc = await WebContainer.boot({ languages: [python(), ruby(), php(), java()] });

  // The programs are files next to this one.
  const names = ['data.json', 'sort.py', 'sort.rb', 'sort.php', 'Sort.java'];
  const files = await Promise.all(names.map(async (name) => [name, { file: { contents: await (await fetch(name)).text() } }]));
  await wc.mount(Object.fromEntries(files));

  let ok = true;
  const run = async (command) => {
    log(`$ ${command}\n`, 'step');
    const t0 = performance.now();
    const proc = await wc.spawn('jsh', ['-c', command]);
    let out = '';
    proc.output.pipeTo(new WritableStream({ write: (chunk) => (log(chunk), (out += chunk)) }));
    const code = await proc.exit;
    log(`exit ${code}, ${Math.round(performance.now() - t0)} ms\n\n`, code ? 'err' : 'ok');
    ok &&= code === 0 && /1, ?2, ?3/.test(out);
  };

  await run('python sort.py');
  await run('ruby sort.rb');
  await run('php sort.php');
  await run('java Sort.java 3 1 2');
  // They are ordinary processes, so they work in pipelines with everything else.
  await run(`node -p "'1, 2, 3'" | python -c "print(input() + ' through a pipe')"`);
  document.body.dataset.status = ok ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
