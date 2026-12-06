// Monaco-based editor pane: one model per opened file (keeps undo history and view state when
// switching), a tab per open file, Ctrl/⌘+S (or auto save) writes into the container, and open
// files follow changes made on disk.
import { monaco, languageFor } from './monaco.js';
import { isBinary, formatBytes, basename, dirname } from './fsutil.js';
import { fileIcon, icon, choose } from './ui.js';

const $ = (id) => document.getElementById(id);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', avif: 'image/avif', bmp: 'image/bmp' };
const decoder = new TextDecoder();
const AUTOSAVE_DELAY = 800;
const narrow = matchMedia('(max-width: 768px)');
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = isMac ? '⌘' : 'Ctrl+';

export function createEditor({ wc, status, onDirtyChange = () => {}, onDownload = () => {}, onQuickOpen = () => {} }) {
  const host = $('editor');
  const empty = $('editor-empty');
  const strip = $('editor-tabs');
  const pref = (key, fallback) => (localStorage.getItem(`owc.${key}`) ?? fallback) === '1';
  let wordWrap = pref('wordWrap', '0');
  let autoSave = pref('autoSave', '0');

  const sizeOptions = () =>
    narrow.matches
      ? { fontSize: 14, lineHeight: 21, lineNumbersMinChars: 3, folding: false, lineDecorationsWidth: 4 }
      : { fontSize: 13, lineHeight: 20, lineNumbersMinChars: 4, folding: true, lineDecorationsWidth: 10 };
  const editor = monaco.editor.create(host, {
    model: null,
    theme: 'owc-dark',
    automaticLayout: true,
    fontFamily: "ui-monospace, SFMono-Regular, 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    ...sizeOptions(),
    tabSize: 2,
    minimap: { enabled: false },
    wordWrap: wordWrap ? 'on' : 'off',
    scrollBeyondLastLine: false,
    padding: { top: 8, bottom: 8 },
    fixedOverflowWidgets: true,
    renderLineHighlight: 'line',
    stickyScroll: { enabled: false },
    smoothScrolling: true,
    'semanticHighlighting.enabled': false,
  });
  narrow.addEventListener('change', () => editor.updateOptions(sizeOptions()));

  /** path → { path, model, saved, disk, view, watcher } (binary files: { path, binary, size }) */
  const docs = new Map();
  /** Paths open in tabs, in tab order. */
  const order = [];
  let current = null;
  const uriFor = (path) => monaco.Uri.file(`${wc.workdir}/${path}`);
  const isDirty = (doc) => !!doc?.model && doc.model.getAlternativeVersionId() !== doc.saved;

  // ---------------------------------------------------------------------------
  // Rendering: tabs, toolbar state, the empty / binary placeholder
  // ---------------------------------------------------------------------------
  function renderTabs() {
    const names = new Map();
    for (const p of order) names.set(basename(p), (names.get(basename(p)) ?? 0) + 1);
    strip.replaceChildren(
      ...order.map((path) => {
        const tab = document.createElement('div');
        const on = path === current;
        tab.className = `etab${on ? ' active' : ''}${isDirty(docs.get(path)) ? ' dirty' : ''}`;
        tab.dataset.path = path;
        tab.title = `${wc.workdir}/${path}`;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(on));
        const name = Object.assign(document.createElement('span'), { className: 'etab-name', textContent: basename(path) });
        // Same file name open twice (e.g. two index.js): show the folder to tell them apart.
        if (names.get(basename(path)) > 1 && path.includes('/')) {
          name.appendChild(Object.assign(document.createElement('small'), { textContent: ` ${dirname(path)}` }));
        }
        const close = Object.assign(document.createElement('button'), { className: 'etab-close', title: 'Close', tabIndex: -1 });
        close.setAttribute('aria-label', `Close ${basename(path)}`);
        close.append(icon('circle-filled', 'dot'), icon('close', 'x'));
        tab.append(fileIcon(basename(path)), name, close);
        return tab;
      }),
    );
    strip.querySelector('.etab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function renderActions() {
    const doc = docs.get(current);
    const save = $('save');
    save.disabled = !isDirty(doc);
    save.title = isDirty(doc) ? `Save (${MOD}S)` : doc?.model ? 'Saved' : 'Save';
    const wrap = $('word-wrap');
    wrap.setAttribute('aria-pressed', String(wordWrap));
    const auto = $('auto-save');
    auto.setAttribute('aria-pressed', String(autoSave));
    auto.replaceChildren(icon(autoSave ? 'sync' : 'sync-ignored'));
    auto.title = autoSave ? 'Auto save is on: changes are saved as you type' : 'Auto save is off (click to save as you type)';
  }

  function render() {
    renderTabs();
    renderActions();
    const doc = docs.get(current);
    const binary = doc?.binary;
    host.hidden = !doc || binary;
    empty.hidden = !!doc && !binary;
    empty.replaceChildren();
    if (!doc) {
      if (current) {
        empty.textContent = `${current} is not available`;
      } else {
        const p = (html) => Object.assign(document.createElement('p'), { innerHTML: html });
        empty.append(
          p('Select a file in the tree to edit it'),
          p(`<kbd>${MOD}P</kbd> open a file &nbsp;·&nbsp; <kbd>${MOD}S</kbd> save &nbsp;·&nbsp; <kbd>Alt+Z</kbd> word wrap`),
        );
        empty.lastChild.className = 'shortcuts';
      }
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

  // ---------------------------------------------------------------------------
  // Documents
  // ---------------------------------------------------------------------------
  function track(doc) {
    doc.model.onDidChangeContent(() => {
      const dirty = isDirty(doc);
      if (dirty !== doc.wasDirty) {
        doc.wasDirty = dirty;
        onDirtyChange(doc.path, dirty);
        render();
      }
      clearTimeout(doc.saveTimer);
      if (autoSave && dirty) doc.saveTimer = setTimeout(() => save(doc.path, { auto: true }).catch(() => {}), AUTOSAVE_DELAY);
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
    clearTimeout(doc.saveTimer);
    doc.watcher?.close();
    doc.model?.dispose();
    if (doc.image) URL.revokeObjectURL(doc.image);
    docs.delete(doc.path);
    if (doc.wasDirty) onDirtyChange(doc.path, false);
  }

  /** Forget `path` entirely (model and tab); returns the tab index it had. */
  function drop(path) {
    const doc = docs.get(path);
    if (doc) dispose(doc);
    const i = order.indexOf(path);
    if (i >= 0) order.splice(i, 1);
    return i;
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
    if (!order.includes(path)) {
      // A new tab goes right after the current one, like most editors.
      const at = prev ? order.indexOf(prev.path) : -1;
      order.splice(at >= 0 ? at + 1 : order.length, 0, path);
    }
    let doc = docs.get(path);
    if (!doc) {
      render(); // show the tab right away
      try {
        doc = await load(path);
      } catch (e) {
        status(`cannot open ${path}: ${e.message}`);
        drop(path);
        if (current === path) current = null;
        render();
        return;
      }
      if (docs.has(path)) doc = docs.get(path);
      else docs.set(path, doc);
      if (current !== path) return render(); // another file was opened meanwhile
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

  /** Close a tab; asks what to do with unsaved changes. Resolves false when cancelled. */
  async function close(path = current) {
    if (!path || !order.includes(path)) return true;
    const doc = docs.get(path);
    if (isDirty(doc)) {
      const choice = await choose(`Save changes to ${basename(path)}?`, 'Your changes will be lost if you don’t save them.', [
        { label: 'Don’t Save', value: 'discard' },
        { label: 'Save', value: 'save', primary: true },
      ]);
      if (!choice) return false;
      if (choice === 'save') await save(path);
    }
    const i = drop(path);
    if (path === current) {
      current = null;
      editor.setModel(null);
      const next = order[Math.min(i, order.length - 1)];
      if (next) return open(next).then(() => true);
    }
    render();
    return true;
  }

  async function save(path = current, { auto = false } = {}) {
    const doc = docs.get(path);
    if (!doc?.model) return false;
    clearTimeout(doc.saveTimer);
    const text = doc.model.getValue();
    const version = doc.model.getAlternativeVersionId();
    doc.disk = text; // so the watcher doesn't treat our own write as an external change
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    if (dir) await wc.fs.mkdir(dir, { recursive: true });
    await wc.fs.writeFile(path, text);
    doc.saved = version;
    doc.wasDirty = isDirty(doc);
    onDirtyChange(path, doc.wasDirty);
    render();
    status(`${auto ? 'auto-saved' : 'saved'} ${path}`, true);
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
    let reopen = null;
    for (const path of [...order]) {
      if (!under(path, from)) continue;
      const next = to + path.slice(from.length);
      order[order.indexOf(path)] = next;
      const doc = docs.get(path);
      if (doc?.model) {
        const dirty = isDirty(doc);
        const text = doc.model.getValue();
        const view = path === current ? editor.saveViewState() : doc.view;
        dispose(doc);
        const model = monaco.editor.createModel(text, languageFor(next), uriFor(next));
        const moved = { path: next, model, saved: dirty ? -1 : model.getAlternativeVersionId(), disk: doc.disk, view, wasDirty: dirty };
        track(moved);
        docs.set(next, moved);
        if (dirty) onDirtyChange(next, true);
      } else if (doc) {
        dispose(doc);
      }
      if (path === current) reopen = next;
    }
    if (reopen) {
      current = null;
      await open(reopen);
    } else {
      render();
    }
  }

  /** The explorer deleted `path` (a file or a folder). */
  function removed(path) {
    for (const p of [...order]) {
      if (!under(p, path)) continue;
      if (p === current) {
        current = null;
        editor.setModel(null);
      }
      drop(p);
    }
    if (!current && order.length) return open(order[order.length - 1]);
    render();
  }

  function closeAll() {
    for (const doc of [...docs.values()]) dispose(doc);
    order.length = 0;
    current = null;
    editor.setModel(null);
    render();
  }

  function setWordWrap(on) {
    wordWrap = on;
    localStorage.setItem('owc.wordWrap', on ? '1' : '0');
    editor.updateOptions({ wordWrap: on ? 'on' : 'off' });
    renderActions();
  }

  function setAutoSave(on) {
    autoSave = on;
    localStorage.setItem('owc.autoSave', on ? '1' : '0');
    if (on) for (const p of order) if (isDirty(docs.get(p))) save(p, { auto: true }).catch(() => {});
    renderActions();
  }

  // ---------------------------------------------------------------------------
  // Tabs, toolbar and keyboard shortcuts
  // ---------------------------------------------------------------------------
  strip.addEventListener('click', (e) => {
    const tab = e.target.closest('.etab');
    if (!tab) return;
    if (e.target.closest('.etab-close')) close(tab.dataset.path);
    else open(tab.dataset.path, { focus: !narrow.matches });
  });
  // Middle click closes a tab.
  strip.addEventListener('auxclick', (e) => {
    const tab = e.target.closest('.etab');
    if (tab && e.button === 1) {
      e.preventDefault();
      close(tab.dataset.path);
    }
  });
  strip.addEventListener('mousedown', (e) => e.button === 1 && e.preventDefault()); // no autoscroll
  // Vertical mouse wheel scrolls the tab strip sideways.
  strip.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      strip.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  const actions = {
    'quick-open': ['go-to-file', `Go to File… (${MOD}P)`, () => onQuickOpen()],
    'word-wrap': ['word-wrap', 'Toggle Word Wrap (Alt+Z)', () => setWordWrap(!wordWrap)],
    'auto-save': ['sync-ignored', '', () => setAutoSave(!autoSave)],
    save: ['save', '', () => save()],
  };
  for (const [id, [ico, title, run]] of Object.entries(actions)) {
    const b = $(id);
    b.replaceChildren(icon(ico));
    b.setAttribute('aria-label', title || id.replace('-', ' '));
    if (title) b.title = title;
    b.onclick = run;
  }

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => onQuickOpen());
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => setWordWrap(!wordWrap));
  // Outside the editor (except in a terminal): Ctrl/⌘+S saves instead of "Save page as…",
  // Ctrl/⌘+P opens a file instead of printing.
  addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.target.closest?.('.terminal, .monaco-editor')) return;
    const key = e.key.toLowerCase();
    if (key === 's') save();
    else if (key === 'p') onQuickOpen();
    else return;
    e.preventDefault();
  });
  render();

  return {
    editor,
    open,
    close,
    save,
    syncAll,
    renamed,
    removed,
    closeAll,
    get current() {
      return current;
    },
    get openPaths() {
      return [...order];
    },
    isDirty: (path) => isDirty(docs.get(path)),
    dirtyPaths: () => [...docs.values()].filter(isDirty).map((d) => d.path),
  };
}
