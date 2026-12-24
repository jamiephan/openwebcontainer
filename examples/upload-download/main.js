// Move files between the user's computer and the container: pick or drop files (or a whole
// folder) to mount them, process them with a command, and download single files or the whole
// folder as a .tar.gz made by `tar` in the container.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

/** Turn a list of browser File objects into a FileSystemTree (keeping folder paths). */
async function toTree(files) {
  const root = {};
  for (const file of files) {
    const parts = (file.webkitRelativePath || file.name).split('/');
    let dir = root;
    for (const seg of parts.slice(0, -1)) dir = (dir[seg] ??= { directory: {} }).directory;
    dir[parts.at(-1)] = { file: { contents: new Uint8Array(await file.arrayBuffer()) } };
  }
  return root;
}

/** Offer bytes as a download. */
function download(bytes, name, type = 'application/octet-stream') {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([bytes], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function sh(wc, script) {
  const proc = await wc.spawn('sh', ['-c', script]);
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
  const code = await proc.exit;
  if (code !== 0) throw new Error(`${script} exited with ${code}:\n${out}`);
  return out;
}

/** List uploads/ with sizes, line counts and download buttons. */
async function refresh(wc) {
  const list = (await sh(wc, 'cd uploads && find . -type f | sort')).split('\n').filter(Boolean).map((p) => p.slice(2));
  const rows = [];
  for (const path of list) {
    const { size } = await wc.fs.stat(`uploads/${path}`);
    const lines = (await sh(wc, `wc -l < 'uploads/${path.replace(/'/g, "'\\''")}'`)).trim();
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td></td><td></td><td><button>Download</button></td>';
    tr.cells[0].textContent = path;
    tr.cells[1].textContent = `${size} B`;
    tr.cells[2].textContent = `${lines} lines`;
    tr.querySelector('button').onclick = async () => download(await wc.fs.readFile(`uploads/${path}`), path.split('/').at(-1));
    rows.push(tr);
  }
  $('files').replaceChildren(...rows);
  return list;
}

try {
  const wc = await WebContainer.boot();
  // Start with one file so there is something to download.
  await wc.mount({ uploads: { directory: { 'hello.txt': { file: { contents: 'Hello from the container.\nDrop your own files here.\n' } } } } });

  const add = async (files) => {
    if (!files.length) return;
    await wc.mount(await toTree(files), { mountPoint: 'uploads' });
    log(`mounted ${files.length} file(s) into uploads/\n`, 'ok');
    await refresh(wc);
  };
  $('pick').onchange = (e) => add([...e.target.files]);
  $('pick-dir').onchange = (e) => add([...e.target.files]);
  const drop = $('drop');
  drop.ondragover = (e) => (e.preventDefault(), drop.classList.add('over'));
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    add([...e.dataTransfer.files]);
  };

  // The whole folder as an archive, made by the shell's tar applet inside the container.
  $('archive').onclick = async () => {
    await sh(wc, 'tar -czf /tmp/uploads.tar.gz uploads');
    const bytes = await wc.fs.readFile('/tmp/uploads.tar.gz');
    log(`uploads.tar.gz: ${bytes.byteLength} bytes\n`, 'ok');
    download(bytes, 'uploads.tar.gz', 'application/gzip');
  };

  const files = await refresh(wc);
  log(`uploads/ has ${files.length} file(s)\n`);
  // Check that archiving works (without downloading anything yet).
  log(await sh(wc, 'tar -czf /tmp/uploads.tar.gz uploads && tar -tzf /tmp/uploads.tar.gz'));
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
