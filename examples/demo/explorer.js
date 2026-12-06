// Files pane: a collapsible tree of the container's working directory with create / rename /
// delete / download, uploads (files, folders, drag & drop from the OS), moving entries by drag,
// and importing a folder from the computer via the File System Access API (+ saving back).
import { icon, fileIcon, showMenu, choose } from './ui.js';
import {
  join, dirname, basename, readDirectoryHandle, readDroppedEntries, fileListItems, writeItems, syncToHandle,
  formatBytes, SKIP_DIRS,
} from './fsutil.js';

const $ = (id) => document.getElementById(id);
const INTERNAL = 'application/x-owc-path';
const isHidden = (name) => name.startsWith('.') || name === 'node_modules';
const under = (path, prefix) => path === prefix || path.startsWith(prefix + '/');

export function createExplorer({ wc, status, editor, onReplaceProject = async () => {} }) {
  const tree = $('tree');
  const pane = tree.closest('section');
  const expanded = new Set();
  const known = new Set(); // directories seen at least once (top-level ones start expanded)
  let showHidden = localStorage.getItem('owc.showHidden') === '1';
  let selected = null; // { path, dir } of the last clicked row: target of New File / New Folder
  let editing = false;
  let lastSig = '';
  let linked = null; // { handle, base } when a folder from the computer was opened

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  async function collect() {
    const rows = [];
    const walk = async (dir, depth) => {
      let entries;
      try {
        entries = await wc.fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (!showHidden) entries = entries.filter((e) => !isHidden(e.name));
      entries.sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name));
      for (const e of entries) {
        const path = join(dir, e.name);
        const isDir = e.isDirectory();
        if (isDir && !known.has(path)) {
          known.add(path);
          if (depth === 0 && !isHidden(e.name) && !SKIP_DIRS.has(e.name)) expanded.add(path);
        }
        const open = isDir && expanded.has(path);
        rows.push({ path, name: e.name, dir: isDir, depth, open, link: e.isSymbolicLink() });
        if (open) await walk(path, depth + 1);
      }
    };
    await walk('.', 0);
    return rows;
  }

  function rowEl(r) {
    const li = document.createElement('li');
    li.className = `row${r.dir ? ' dir' : ''}${r.open ? ' open' : ''}`;
    li.dataset.path = r.path;
    if (r.dir) li.dataset.dir = '1';
    li.style.setProperty('--depth', r.depth);
    li.title = r.path;
    li.draggable = true;
    li.setAttribute('role', 'treeitem');
    if (r.dir) li.setAttribute('aria-expanded', String(r.open));
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: r.name });
    const more = Object.assign(document.createElement('button'), { className: 'more', title: 'More actions' });
    more.appendChild(icon('ellipsis'));
    li.append(
      r.dir ? icon(r.open ? 'chevron-down' : 'chevron-right', 'twisty') : icon('', 'twisty'),
      r.dir ? icon('folder', 'kind') : fileIcon(r.name, 'kind'),
      name,
      more,
    );
    return li;
  }

  function decorate() {
    for (const li of tree.children) {
      const p = li.dataset.path;
      if (!p) continue;
      li.classList.toggle('active', p === editor.current);
      li.classList.toggle('selected', p === selected?.path);
      li.classList.toggle('dirty', !li.dataset.dir && editor.isDirty(p));
    }
  }

  /** Re-read the tree (only the expanded folders) and update the DOM if anything changed. */
  async function doRender() {
    const rows = await collect();
    if (editing) return;
    const sig = rows.map((r) => `${r.path}|${r.dir}|${r.open}`).join('\n');
    if (sig !== lastSig) {
      lastSig = sig;
      tree.replaceChildren(...rows.map(rowEl));
      if (!rows.length) {
        tree.appendChild(Object.assign(document.createElement('li'), { className: 'empty', textContent: 'No files yet — create one or drop files here' }));
      }
    }
    decorate();
  }
  // Renders are serialized; calls made while one runs coalesce into a single follow-up render.
  let chain = Promise.resolve();
  let queued = null;
  function render() {
    if (editing) return Promise.resolve();
    queued ??= chain = chain.then(() => {
      queued = null;
      return doRender();
    }).catch((e) => console.warn('explorer render failed', e));
    return queued;
  }

  // -------------------------------------------------------------------------
  // Inline name input (new file / folder, rename)
  // -------------------------------------------------------------------------
  function inlineInput({ anchor, before = false, depth, initial = '', kind }) {
    return new Promise((resolve) => {
      editing = true;
      const li = document.createElement('li');
      li.className = 'row editing';
      li.style.setProperty('--depth', depth);
      const input = Object.assign(document.createElement('input'), { value: initial, spellcheck: false });
      input.setAttribute('aria-label', kind === 'dir' ? 'Folder name' : 'File name');
      li.append(icon('', 'twisty'), icon(kind === 'dir' ? 'folder' : 'file', 'kind'), input);
      if (!anchor) tree.prepend(li);
      else if (before) anchor.before(li);
      else anchor.after(li);
      if (anchor && before) anchor.hidden = true;
      input.focus();
      const dot = initial.lastIndexOf('.');
      input.setSelectionRange(0, kind === 'file' && dot > 0 ? dot : initial.length);
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        li.remove();
        if (anchor) anchor.hidden = false;
        editing = false;
        resolve(value?.trim() ? value.trim().replace(/^\/+|\/+$/g, '') : null);
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        // preventDefault: otherwise the key also reaches the editor, which gets focus right after.
        if (e.key === 'Enter' || e.key === 'Escape') e.preventDefault();
        if (e.key === 'Enter') finish(input.value);
        if (e.key === 'Escape') finish(null);
      });
      input.addEventListener('blur', () => finish(input.value));
      input.addEventListener('click', (e) => e.stopPropagation());
    });
  }

  const rowOf = (path) => [...tree.children].find((li) => li.dataset.path === path);
  const depthOf = (path) => (path === '.' ? -1 : path.split('/').length - 1);
  /** Folder that toolbar actions target: the selected folder, or the selected file's folder. */
  const targetDir = () => (!selected ? '.' : selected.dir ? selected.path : dirname(selected.path));

  async function exists(path) {
    try {
      return await wc.fs.exists(path);
    } catch {
      return false;
    }
  }

  async function createEntry(kind, dir = targetDir()) {
    if (dir !== '.') expanded.add(dir);
    lastSig = '';
    await render();
    const anchor = dir === '.' ? null : rowOf(dir);
    const name = await inlineInput({ anchor, depth: depthOf(dir) + 1, kind });
    if (!name) return render();
    const path = join(dir, name);
    if (await exists(path)) {
      status(`${path} already exists`);
      return render();
    }
    try {
      if (kind === 'dir') {
        await wc.fs.mkdir(path, { recursive: true });
        expanded.add(path);
        known.add(path);
      } else {
        if (path.includes('/')) await wc.fs.mkdir(dirname(path), { recursive: true });
        await wc.fs.writeFile(path, '');
      }
    } catch (e) {
      status(`cannot create ${path}: ${e.message}`);
      return render();
    }
    for (let d = dirname(path); d !== '.'; d = dirname(d)) expanded.add(d);
    selected = { path, dir: kind === 'dir' };
    status(`created ${path}`, true);
    await render();
    if (kind === 'file') await openFile(path, true);
  }

  async function move(from, to) {
    if (from === to) return;
    if (under(to, from)) return status(`cannot move ${from} into itself`);
    if (await exists(to)) return status(`${to} already exists`);
    try {
      await wc.fs.rename(from, to);
    } catch (e) {
      return status(`cannot move ${from}: ${e.message}`);
    }
    for (const set of [expanded, known]) {
      for (const p of [...set]) {
        if (!under(p, from)) continue;
        set.delete(p);
        set.add(to + p.slice(from.length));
      }
    }
    if (selected && under(selected.path, from)) selected = { ...selected, path: to + selected.path.slice(from.length) };
    await editor.renamed(from, to);
    status(`renamed ${from} → ${to}`, true);
    await render();
  }

  async function rename(path) {
    const li = rowOf(path);
    if (!li) return;
    const name = await inlineInput({ anchor: li, before: true, depth: depthOf(path), initial: basename(path), kind: li.dataset.dir ? 'dir' : 'file' });
    if (!name || name === basename(path)) return render();
    await move(path, join(dirname(path), name));
  }

  async function remove(path, isDir) {
    const dirty = editor.dirtyPaths().filter((p) => under(p, path));
    const what = isDir ? `the folder "${path}" and all of its contents` : `"${path}"`;
    if (!confirm(`Delete ${what}?${dirty.length ? `\n\nUnsaved changes in ${dirty.join(', ')} will be lost.` : ''}`)) return;
    try {
      await wc.fs.rm(path, { recursive: true, force: true });
    } catch (e) {
      return status(`cannot delete ${path}: ${e.message}`);
    }
    editor.removed(path);
    if (selected && under(selected.path, path)) selected = null;
    status(`deleted ${path}`, true);
    await render();
  }

  async function download(path) {
    const bytes = await wc.fs.readFile(path);
    const url = URL.createObjectURL(new Blob([bytes]));
    const a = Object.assign(document.createElement('a'), { href: url, download: basename(path) });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function openFile(path, focus = false) {
    selected = { path, dir: false };
    await editor.open(path, { focus });
    decorate();
  }

  // -------------------------------------------------------------------------
  // Uploads: file inputs, drag & drop, folder import
  // -------------------------------------------------------------------------
  async function upload(dir, items, skipped = []) {
    if (!items.length) return status(skipped.length ? `nothing to upload (skipped ${skipped.join(', ')})` : 'nothing to upload');
    if (dir !== '.') expanded.add(dir);
    const { files, bytes } = await writeItems(wc, dir, items, {
      onProgress: (n, total, p) => (n % 25 === 0 || n === total) && status(`uploading ${n}/${total} · ${p}`),
    });
    for (const item of items) {
      const top = item.path.split('/')[0];
      if (item.path.includes('/') || item.dir) expanded.add(join(dir, top));
    }
    status(`uploaded ${files} file${files === 1 ? '' : 's'} (${formatBytes(bytes)}) to ${dir === '.' ? 'the project' : dir}${skipped.length ? ` · skipped ${skipped.join(', ')}` : ''}`, true);
    await render();
    await editor.syncAll();
    if (files === 1 && !items[0].path.includes('/')) await openFile(join(dir, items[0].path));
  }

  let uploadDir = '.';
  const fileInput = $('upload-files');
  const folderInput = $('upload-folder');
  const pick = (input, dir) => {
    uploadDir = dir;
    input.value = '';
    input.click();
  };
  for (const input of [fileInput, folderInput]) {
    input.addEventListener('change', () => {
      const { items, skipped } = fileListItems(input.files, input === folderInput ? undefined : { skip: () => false });
      upload(uploadDir, items, skipped).catch((e) => status(`upload failed: ${e.message}`));
    });
  }

  /** Import a FileSystemDirectoryHandle: `mode` = 'replace' (new project) | 'folder' (subfolder). */
  async function importHandle(handle, mode) {
    status(`reading ${handle.name}…`);
    const { tree: files, files: count, bytes, skipped } = await readDirectoryHandle(handle, {
      onProgress: (n, p) => n % 25 === 0 && status(`reading ${n} files · ${p}`),
    });
    let base = '.';
    if (mode === 'replace') {
      await onReplaceProject();
      await wc.fs.rm('.', { recursive: true, force: true }).catch(() => {});
      await wc.fs.mkdir('.', { recursive: true });
      expanded.clear();
      known.clear();
      selected = null;
      await wc.mount(files);
    } else {
      base = handle.name;
      for (let i = 2; await exists(base); i++) base = `${handle.name}-${i}`;
      await wc.fs.mkdir(base, { recursive: true });
      await wc.mount({ [base]: { directory: files } });
      expanded.add(base);
    }
    linked = { handle, base };
    $('save-local').hidden = false;
    $('save-local').title = `Save changes back to "${handle.name}" on your computer`;
    lastSig = '';
    await render();
    const skippedText = skipped.length ? ` · skipped ${skipped.slice(0, 4).join(', ')}${skipped.length > 4 ? ` +${skipped.length - 4}` : ''}` : '';
    const hasPkg = !!files['package.json'];
    status(`imported ${count} files (${formatBytes(bytes)}) from ${handle.name}${skippedText}${hasPkg ? ' · run npm install' : ''}`, true);
    const first = ['package.json', 'README.md', 'index.js', 'index.html'].find((f) => files[f]?.file);
    if (first) await openFile(join(base, first));
    return { base, files: count, bytes, skipped };
  }

  async function openFolder() {
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: 'owc-project', mode: 'read' });
    } catch (e) {
      if (e.name !== 'AbortError') status(`cannot open folder: ${e.message}`);
      return;
    }
    const hasFiles = (await wc.fs.readdir('.').catch(() => [])).length > 0;
    const mode = !hasFiles
      ? 'replace'
      : await choose(`Open "${handle.name}"`, `Replace the current project with "${handle.name}", or add it as a folder next to the current files? ${[...SKIP_DIRS].slice(0, 2).join(' and ')} folders are skipped.`, [
        { label: 'Add as folder', value: 'folder' },
        { label: 'Replace project', value: 'replace', primary: true },
      ]);
    if (!mode) return;
    const dirty = editor.dirtyPaths();
    if (mode === 'replace' && dirty.length && !confirm(`Discard unsaved changes in ${dirty.join(', ')}?`)) return;
    await importHandle(handle, mode).catch((e) => status(`import failed: ${e.message}`));
  }

  async function saveLocal() {
    if (!linked) return;
    const { handle, base } = linked;
    try {
      if ((await handle.queryPermission?.({ mode: 'readwrite' })) !== 'granted' && (await handle.requestPermission?.({ mode: 'readwrite' })) !== 'granted') {
        return status('write permission denied');
      }
      for (const p of editor.dirtyPaths()) if (under(p, base) || base === '.') await editor.save(p);
      status(`saving to ${handle.name}…`);
      const { written, unchanged } = await syncToHandle(wc, base, handle);
      status(`saved ${written} file${written === 1 ? '' : 's'} to ${handle.name} (${unchanged} unchanged)`, true);
    } catch (e) {
      status(`save to computer failed: ${e.message}`);
    }
  }

  // Drag & drop: files/folders from the OS (upload) and rows within the tree (move).
  const dropDir = (target) => {
    const li = target.closest?.('#tree li.row');
    if (!li?.dataset.path) return '.';
    return li.dataset.dir ? li.dataset.path : dirname(li.dataset.path);
  };
  let dropHighlight = null;
  const highlight = (dir) => {
    const el = dir === '.' ? tree : rowOf(dir);
    if (el === dropHighlight) return;
    dropHighlight?.classList.remove('drop-target');
    dropHighlight = el;
    el?.classList.add('drop-target');
  };
  tree.addEventListener('dragstart', (e) => {
    const li = e.target.closest('li.row');
    if (!li?.dataset.path) return;
    e.dataTransfer.setData(INTERNAL, li.dataset.path);
    e.dataTransfer.setData('text/plain', li.dataset.path);
    e.dataTransfer.effectAllowed = 'move';
  });
  pane.addEventListener('dragover', (e) => {
    const types = [...e.dataTransfer.types];
    if (!types.includes('Files') && !types.includes(INTERNAL)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = types.includes(INTERNAL) ? 'move' : 'copy';
    highlight(dropDir(e.target));
  });
  pane.addEventListener('dragleave', (e) => {
    if (!pane.contains(e.relatedTarget)) highlight(null);
  });
  pane.addEventListener('drop', (e) => {
    const types = [...e.dataTransfer.types];
    if (!types.includes('Files') && !types.includes(INTERNAL)) return;
    e.preventDefault();
    highlight(null);
    const dir = dropDir(e.target);
    const from = e.dataTransfer.getData(INTERNAL);
    if (from) {
      move(from, join(dir, basename(from)));
      return;
    }
    // Entries must be grabbed synchronously: the DataTransfer is emptied after this handler.
    const entries = [...e.dataTransfer.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.());
    const files = [...e.dataTransfer.files];
    (async () => {
      let items;
      let skipped = [];
      if (entries.length && entries.every(Boolean)) ({ items, skipped } = await readDroppedEntries(entries));
      else items = files.map((file) => ({ path: file.name, file }));
      await upload(dir, items, skipped);
    })().catch((err) => status(`upload failed: ${err.message}`));
  });

  // -------------------------------------------------------------------------
  // Mouse / keyboard on rows, context menus, toolbar
  // -------------------------------------------------------------------------
  function toggle(path) {
    if (expanded.has(path)) expanded.delete(path);
    else expanded.add(path);
    render();
  }

  function menuFor(li, x, y) {
    if (!li?.dataset.path) {
      selected = null;
      decorate();
      return showMenu(x, y, [
        { label: 'New File…', icon: 'new-file', run: () => createEntry('file', '.') },
        { label: 'New Folder…', icon: 'new-folder', run: () => createEntry('dir', '.') },
        '-',
        { label: 'Upload Files…', icon: 'cloud-upload', run: () => pick(fileInput, '.') },
        { label: 'Upload Folder…', icon: 'folder-library', run: () => pick(folderInput, '.') },
      ]);
    }
    const path = li.dataset.path;
    const isDir = !!li.dataset.dir;
    selected = { path, dir: isDir };
    decorate();
    const items = isDir
      ? [
        { label: 'New File…', icon: 'new-file', run: () => createEntry('file', path) },
        { label: 'New Folder…', icon: 'new-folder', run: () => createEntry('dir', path) },
        { label: 'Upload Files…', icon: 'cloud-upload', run: () => pick(fileInput, path) },
        '-',
      ]
      : [{ label: 'Open', icon: 'go-to-file', run: () => openFile(path, true) }, { label: 'Download', icon: 'download', run: () => download(path) }, '-'];
    items.push(
      { label: 'Rename…', icon: 'edit', run: () => rename(path) },
      { label: 'Delete', icon: 'trash', danger: true, run: () => remove(path, isDir) },
    );
    showMenu(x, y, items);
  }

  tree.addEventListener('click', (e) => {
    const li = e.target.closest('li.row');
    if (!li?.dataset.path) {
      selected = null;
      return decorate();
    }
    const more = e.target.closest('.more');
    if (more) {
      const r = more.getBoundingClientRect();
      return menuFor(li, r.left, r.bottom + 2);
    }
    if (li.dataset.dir) {
      selected = { path: li.dataset.path, dir: true };
      toggle(li.dataset.path);
    } else {
      openFile(li.dataset.path);
    }
  });
  tree.addEventListener('dblclick', (e) => {
    const li = e.target.closest('li.row');
    if (li?.dataset.path && !li.dataset.dir) editor.editor.focus();
  });
  pane.addEventListener('contextmenu', (e) => {
    if (e.target.closest('input')) return;
    e.preventDefault();
    menuFor(e.target.closest('#tree li.row'), e.clientX, e.clientY);
  });
  tree.addEventListener('keydown', (e) => {
    if (!selected || e.target !== tree) return;
    if (e.key === 'F2') rename(selected.path);
    else if (e.key === 'Delete') remove(selected.path, selected.dir);
    else return;
    e.preventDefault();
  });

  const setHidden = (on) => {
    showHidden = on;
    localStorage.setItem('owc.showHidden', on ? '1' : '0');
    const b = $('toggle-hidden');
    b.replaceChildren(icon(on ? 'eye' : 'eye-closed'));
    b.title = on ? 'Hide node_modules and dotfiles' : 'Show hidden files (node_modules, dotfiles)';
    b.setAttribute('aria-pressed', String(on));
    render();
  };

  const toolbar = {
    'new-file': ['new-file', 'New File…', () => createEntry('file')],
    'new-folder': ['new-folder', 'New Folder…', () => createEntry('dir')],
    'upload-files-btn': ['cloud-upload', 'Upload Files…', () => pick(fileInput, targetDir())],
    'upload-folder-btn': ['folder-library', 'Upload Folder…', () => pick(folderInput, targetDir())],
    'open-folder': ['folder-opened', 'Open Folder from Computer…', openFolder],
    'save-local': ['save-all', 'Save to Computer', saveLocal],
    refresh: ['refresh', 'Refresh', () => {
      lastSig = '';
      render();
      editor.syncAll();
    }],
    'collapse-all': ['collapse-all', 'Collapse Folders', () => {
      expanded.clear();
      render();
    }],
    'toggle-hidden': ['eye-closed', '', () => setHidden(!showHidden)],
  };
  for (const [id, [ico, title, run]] of Object.entries(toolbar)) {
    const b = $(id);
    b.replaceChildren(icon(ico));
    if (title) {
      b.title = title;
      b.setAttribute('aria-label', title);
    }
    b.onclick = run;
  }
  if (typeof window.showDirectoryPicker !== 'function') {
    $('open-folder').disabled = true;
    $('open-folder').title = 'Open Folder from Computer needs the File System Access API (Chromium-based browsers)';
  }
  setHidden(showHidden);

  return {
    render,
    decorate,
    openFile,
    createEntry,
    rename,
    move,
    remove,
    download,
    importHandle,
    saveLocal,
    upload,
    /** Forget folder state (e.g. when a template replaces the project). */
    reset() {
      expanded.clear();
      known.clear();
      selected = null;
      lastSig = '';
      linked = null;
      $('save-local').hidden = true;
    },
    get linked() {
      return linked;
    },
    expanded,
  };
}
