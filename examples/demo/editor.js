// Monaco-based editor pane: one model per opened file (keeps undo history and view state when
// switching), Ctrl/⌘+S saves into the container, open files follow changes made on disk.
import { monaco, languageFor } from './monaco.js';
import { isBinary, formatBytes, basename } from './fsutil.js';
import { fileIcon } from './ui.js';

const $ = (id) => document.getElementById(id);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', avif: 'image/avif', bmp: 'image/bmp' };
const decoder = new TextDecoder();

export function createEditor({ wc, status, onDirtyChange = () => {}, onDownload = () => {} }) {
  const host = $('editor');
  const empty = $('editor-empty');
  const label = $('filename');

  const editor = monaco.editor.create(host, {
    model: null,
    theme: 'owc-dark',
    automaticLayout: true,
    fontFamily: "ui-monospace, SFMono-Regular, 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    fontSize: 12.5,
    lineHeight: 19,
    tabSize: 2,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    padding: { top: 8, bottom: 8 },
    fixedOverflowWidgets: true,
    renderLineHighlight: 'line',
    stickyScroll: { enabled: false },
    'semanticHighlighting.enabled': false,
  });

  /** path → { path, model, saved, disk, view, watcher } (binary files: { path, binary, size }) */
  const docs = new Map();
  let current = null;
  const uriFor = (path) => monaco.Uri.file(`${wc.workdir}/${path}`);
  const isDirty = (doc) => !!doc?.model && doc.model.getAlternativeVersionId() !== doc.saved;

  function render() {
    const doc = docs.get(current);
    label.replaceChildren(...(current ? [fileIcon(basename(current)), current] : ['—']));
    label.title = current ? `${wc.workdir}/${current}` : '';
    label.classList.toggle('dirty', isDirty(doc));
    const binary = doc?.binary;
    host.hidden = !doc || binary;
    empty.hidden = !!doc && !binary;
    empty.replaceChildren();
    if (!doc) {
      empty.textContent = current ? `${current} is not available` : 'Select a file to edit';
    } else if (binary) {
      const info = Object.assign(document.createElement('div'), { textContent: `${basename(current)} · binary file · ${formatBytes(doc.size)}` });
      const dl = Object.assign(document.createElement('button'), { textContent: 'Download', onclick: () => onDownload(current) });
      if (doc.image) {
        const img = Object.assign(document.createElement('img'), { src: doc.image, alt: '' });
        img.onerror = () => img.remove();
        empty.appendChild(img);
      }
      empty.append(info, dl);
    }
  }

  function track(doc) {
    doc.model.onDidChangeContent(() => {
      const dirty = isDirty(doc);
      if (dirty !== doc.wasDirty) {
        doc.wasDirty = dirty;
        onDirtyChange(doc.path, dirty);
        if (doc.path === current) render();
      }
    });
    try {
      doc.watcher = wc.fs.watch(doc.path, () => {
        clearTimeout(doc.timer);
        doc.timer = setTimeout(() => syncFromDisk(doc), 50);
      });
    } catch {
      // Watching is best-effort; the periodic `syncAll()` catches changes too.
    }
  }

  function dispose(doc) {
    clearTimeout(doc.timer);
    doc.watcher?.close();
    doc.model?.dispose();
    if (doc.image) URL.revokeObjectURL(doc.image);
    docs.delete(doc.path);
    if (doc.wasDirty) onDirtyChange(doc.path, false);
  }

  async function load(path) {
    const bytes = await wc.fs.readFile(path);
    if (isBinary(bytes)) {
      const type = IMAGE_TYPES[path.split('.').pop().toLowerCase()];
      const image = type ? URL.createObjectURL(new Blob([bytes], { type })) : null;
      return { path, binary: true, size: bytes.length, image };
    }
    const text = decoder.decode(bytes);
    const model = monaco.editor.createModel(text, languageFor(path), uriFor(path));
    const doc = { path, model, saved: model.getAlternativeVersionId(), disk: text, wasDirty: false };
    track(doc);
    return doc;
  }

  async function open(path, { focus = false } = {}) {
    const prev = docs.get(current);
    if (prev?.model && editor.getModel() === prev.model) prev.view = editor.saveViewState();
    current = path;
    let doc = docs.get(path);
    if (!doc) {
      try {
        doc = await load(path);
      } catch (e) {
        status(`cannot open ${path}: ${e.message}`);
        render();
        return;
      }
      if (current !== path) return; // another file was opened meanwhile
      docs.set(path, doc);
    }
    if (doc.model) {
      editor.setModel(doc.model);
      if (doc.view) editor.restoreViewState(doc.view);
      if (focus) editor.focus();
    } else {
      editor.setModel(null);
    }
    render();
  }

  async function save(path = current) {
    const doc = docs.get(path);
    if (!doc?.model) return false;
    const text = doc.model.getValue();
    const version = doc.model.getAlternativeVersionId();
    doc.disk = text; // so the watcher doesn't treat our own write as an external change
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    if (dir) await wc.fs.mkdir(dir, { recursive: true });
    await wc.fs.writeFile(path, text);
    doc.saved = version;
    doc.wasDirty = isDirty(doc);
    onDirtyChange(path, doc.wasDirty);
    if (path === current) render();
    status(`saved ${path}`, true);
    return true;
  }

  /** Reload a file changed on disk (by a process, the terminal or the explorer). */
  async function syncFromDisk(doc) {
    if (!docs.has(doc.path) || !doc.model) return;
    let text;
    try {
      if (!(await wc.fs.exists(doc.path))) {
        if (!isDirty(doc)) {
          if (doc.path === current) editor.setModel(null);
          dispose(doc);
          if (doc.path === current) render();
        }
        return;
      }
      const bytes = await wc.fs.readFile(doc.path);
      if (isBinary(bytes)) return;
      text = decoder.decode(bytes);
    } catch {
      return;
    }
    if (text === doc.disk || !docs.has(doc.path)) return;
    doc.disk = text;
    if (isDirty(doc)) {
      status(`${doc.path} changed on disk — keeping your unsaved edits`);
      return;
    }
    if (text === doc.model.getValue()) return;
    const view = doc.path === current ? editor.saveViewState() : null;
    // An undoable edit (instead of setValue) keeps the undo history intact.
    doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text }], () => null);
    doc.model.pushStackElement();
    doc.saved = doc.model.getAlternativeVersionId();
    doc.wasDirty = false;
    if (view) editor.restoreViewState(view);
  }

  const syncAll = () => Promise.all([...docs.values()].map(syncFromDisk));
  const under = (path, prefix) => path === prefix || path.startsWith(prefix + '/');

  /** The explorer renamed/moved `from` (a file or a folder) to `to`. */
  async function renamed(from, to) {
    for (const doc of [...docs.values()]) {
      if (!under(doc.path, from)) continue;
      const path = to + doc.path.slice(from.length);
      const wasCurrent = doc.path === current;
      if (doc.model) {
        const dirty = isDirty(doc);
        const text = doc.model.getValue();
        const view = wasCurrent ? editor.saveViewState() : doc.view;
        dispose(doc);
        const model = monaco.editor.createModel(text, languageFor(path), uriFor(path));
        const next = { path, model, saved: dirty ? -1 : model.getAlternativeVersionId(), disk: doc.disk, view, wasDirty: dirty };
        track(next);
        docs.set(path, next);
        if (dirty) onDirtyChange(path, true);
      } else {
        dispose(doc);
      }
      if (wasCurrent) {
        current = null;
        await open(path);
      }
    }
  }

  /** The explorer deleted `path` (a file or a folder). */
  function removed(path) {
    for (const doc of [...docs.values()]) {
      if (!under(doc.path, path)) continue;
      if (doc.path === current) {
        current = null;
        editor.setModel(null);
      }
      dispose(doc);
    }
    render();
  }

  function closeAll() {
    for (const doc of [...docs.values()]) dispose(doc);
    current = null;
    editor.setModel(null);
    render();
  }

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save());
  // Ctrl/⌘+S outside the editor (except in a terminal) saves too, instead of "Save page as…".
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's' && !e.target.closest?.('.terminal, .monaco-editor')) {
      e.preventDefault();
      save();
    }
  });
  render();

  return {
    editor,
    open,
    save,
    syncAll,
    renamed,
    removed,
    closeAll,
    get current() {
      return current;
    },
    isDirty: (path) => isDirty(docs.get(path)),
    dirtyPaths: () => [...docs.values()].filter(isDirty).map((d) => d.path),
  };
}
