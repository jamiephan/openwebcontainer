// Keep a project across page reloads: export the container's files as a binary snapshot, store it
// in IndexedDB, and mount it again on the next visit. The container itself lives in memory, so
// without this every reload starts from an empty file system.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

// --- a tiny IndexedDB key-value store
const db = new Promise((resolve, reject) => {
  const req = indexedDB.open('owc-persistence-example', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('snapshots');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function idb(mode, fn) {
  const tx = (await db).transaction('snapshots', mode);
  const req = fn(tx.objectStore('snapshots'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
  });
}
const load = () => idb('readonly', (s) => s.get('project'));
const save = (bytes) => idb('readwrite', (s) => s.put(bytes, 'project'));
const clear = () => idb('readwrite', (s) => s.delete('project'));

// The program the container runs on every visit: it updates files in the project.
const visitJs = `
const fs = require('node:fs');
const state = fs.existsSync('state.json') ? JSON.parse(fs.readFileSync('state.json', 'utf8')) : { visits: 0 };
state.visits++;
state.last = new Date().toISOString();
fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
fs.appendFileSync('notes/visits.log', \`visit \${state.visits} at \${state.last}\\n\`);
console.log(\`visit #\${state.visits}\`);
`;

try {
  const wc = await WebContainer.boot();

  // 1. Restore the last snapshot, or start a new project.
  const snapshot = await load();
  if (snapshot) {
    await wc.mount(snapshot);
    log(`restored a ${snapshot.byteLength}-byte snapshot from IndexedDB\n`, 'ok');
  } else {
    await wc.mount({ 'visit.js': { file: { contents: visitJs } }, notes: { directory: {} } });
    log('no snapshot yet: mounted a new project\n', 'step');
  }

  // 2. Change the project.
  const proc = await wc.spawn('node', ['visit.js']);
  proc.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  if ((await proc.exit) !== 0) throw new Error('visit.js failed');
  const state = JSON.parse(await wc.fs.readFile('state.json', 'utf-8'));
  $('visits').textContent = state.visits;
  log(await wc.fs.readFile('notes/visits.log', 'utf-8'));

  // 3. Save it. Snapshot whenever it suits the app: after each change, on an interval, or on
  //    `pagehide`. (`excludes` keeps large, re-creatable folders such as node_modules out.)
  const bytes = await wc.export('.', { format: 'binary', excludes: ['node_modules/**'] });
  await save(bytes);
  log(`saved a ${bytes.byteLength}-byte snapshot\n`, 'ok');

  $('reload').onclick = () => location.reload();
  $('clear').onclick = async () => {
    await clear();
    location.reload();
  };
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
