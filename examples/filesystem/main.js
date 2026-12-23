// The page and the processes share one in-memory POSIX file system. Paths given to wc.fs are
// relative to the working directory (wc.workdir), like a process's cwd.
import { WebContainer } from '@openwebcontainer/nodejs';

const logEl = document.getElementById('log');
const log = (text, cls = '') => logEl.append(Object.assign(document.createElement('span'), { className: cls, textContent: text + '\n' }));
const check = (label, ok) => {
  log(`${ok ? '✔' : '✘'} ${label}`, ok ? 'ok' : 'err');
  if (!ok) throw new Error(`check failed: ${label}`);
};

try {
  const wc = await WebContainer.boot();

  // --- write, read, list
  log('writeFile / mkdir / readdir', 'step');
  await wc.fs.mkdir('src/lib', { recursive: true });
  await wc.fs.writeFile('src/lib/math.js', 'exports.add = (a, b) => a + b;\n');
  await wc.fs.writeFile('src/data.bin', new Uint8Array([0, 1, 2, 255])); // binary is fine too
  const entries = await wc.fs.readdir('src', { withFileTypes: true });
  log(entries.map((e) => `  ${e.isDirectory() ? 'dir ' : 'file'} ${e.name}`).join('\n'));
  check('binary round-trip', (await wc.fs.readFile('src/data.bin')).join() === '0,1,2,255');
  check('text read', (await wc.fs.readFile('src/lib/math.js', 'utf-8')).includes('add'));
  const st = await wc.fs.stat('src/lib/math.js'); // OpenWebContainer extension
  log(`  stat: ${st.size} bytes, mode ${st.mode.toString(8)}, file=${st.isFile()}`);

  // --- watch: changes made by a process show up in the page
  log('watch + a process that writes files', 'step');
  const events = [];
  const watcher = wc.fs.watch('src', { recursive: true }, (event, filename) => events.push(`${event} ${filename}`));
  const proc = await wc.spawn('node', ['-e', `
    const fs = require('fs');
    const { add } = require('./src/lib/math.js');
    fs.writeFileSync('src/result.json', JSON.stringify({ sum: add(2, 3) }));
  `]);
  check('node exited 0', (await proc.exit) === 0);
  await new Promise((r) => setTimeout(r, 100)); // watch events are delivered asynchronously
  watcher.close();
  log(`  events: ${events.join(', ') || '(none)'}`);
  check('watch saw result.json', events.some((e) => e.includes('result.json')));
  check('page reads what node wrote', JSON.parse(await wc.fs.readFile('src/result.json', 'utf-8')).sum === 5);

  // --- rename, exists, rm
  log('rename / exists / rm', 'step');
  await wc.fs.rename('src/result.json', 'src/out.json');
  check('renamed', (await wc.fs.exists('src/out.json')) && !(await wc.fs.exists('src/result.json')));

  // --- export / mount: save a project and restore it somewhere else
  log('export → mount', 'step');
  const tree = await wc.export('src', { excludes: ['**/*.bin'] }); // FileSystemTree (JSON-friendly)
  log(`  export(json): ${JSON.stringify(Object.keys(tree))}`);
  const snapshot = await wc.export('src', { format: 'binary' }); // compact Uint8Array
  log(`  export(binary): ${snapshot.byteLength} bytes`);
  await wc.fs.rm('src', { recursive: true });
  check('src removed', !(await wc.fs.exists('src')));
  await wc.mount(snapshot, { mountPoint: 'restored' });
  await wc.mount(tree, { mountPoint: 'from-json' });
  check('binary snapshot restored', (await wc.fs.readFile('restored/data.bin')).length === 4);
  check('json tree restored without *.bin', (await wc.fs.exists('from-json/lib/math.js')) && !(await wc.fs.exists('from-json/data.bin')));

  // the shell sees the same files
  const ls = await wc.spawn('tree', ['.']);
  ls.output.pipeTo(new WritableStream({ write: (d) => logEl.append(d) }));
  await ls.exit;
  document.body.dataset.status = 'done';
} catch (e) {
  log(e.stack || String(e), 'err');
  document.body.dataset.status = 'error';
}
