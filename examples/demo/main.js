// OpenWebContainer demo: a tiny in-browser IDE (files, Monaco editor, terminals, live preview).
import { WebContainer } from '@openwebcontainer/nodejs';
import { python } from '@openwebcontainer/python';
import { ruby } from '@openwebcontainer/ruby';
import { php } from '@openwebcontainer/php';
import { java } from '@openwebcontainer/java';
import { templates, languages, languageOf, fetchTemplate } from './templates.js';
import { tabs, newTab, closeTab, closeAllTabs, attachTerminals, selectTab, initTerminals, showError, runInFirstTab } from './terminals.js';
import { createEditor } from './editor.js';
import { createExplorer } from './explorer.js';
import { createQuickOpen } from './quickopen.js';
import { initLayout, narrow } from './layout.js';

const $ = (id) => document.getElementById(id);
const status = (text, ok = false) => {
  $('status').textContent = text;
  $('status').title = text;
  $('status').classList.toggle('ok', ok);
};

/** Show template `name` in the pickers: its language, and that language's templates (`group` → <optgroup>). */
function showTemplate(name) {
  const language = languageOf(name);
  $('language').value = language;
  $('hint').replaceChildren('jsh — try ', ...languages[language].hint.flatMap((cmd, i) => [i ? ', ' : '', Object.assign(document.createElement('code'), { textContent: cmd })]));
  const select = $('template');
  select.replaceChildren();
  const groups = new Map();
  for (const [key, t] of Object.entries(templates)) {
    if (languageOf(key) !== language) continue;
    const option = new Option(t.label ?? key, key);
    if (t.source) option.title = t.source;
    if (!t.group) {
      select.appendChild(option);
      continue;
    }
    let group = groups.get(t.group);
    if (!group) {
      group = Object.assign(document.createElement('optgroup'), { label: t.group });
      groups.set(t.group, group);
      select.appendChild(group);
    }
    group.appendChild(option);
  }
  select.value = name;
}
for (const [key, l] of Object.entries(languages)) $('language').add(new Option(l.label, key));
const layout = initLayout({
  // Monaco and xterm measure themselves (automaticLayout / ResizeObserver) once their pane shows.
  onView: (view) => view === 'terminal' && tabs.length && selectTab(tabs.find((t) => t.el.classList.contains('active')) ?? tabs[0]),
});

// ---------------------------------------------------------------------------
// Preview pane: an iframe, covered by a placeholder until a server is ready.
// ---------------------------------------------------------------------------
let previewUrl = ''; // root URL of the server shown in the preview
let previewHref = ''; // the page currently shown (follows navigation inside the preview)

/** Show the placeholder over the preview (`busy` adds a spinner), or hide it with `null`. */
function placeholder(text, { busy = false } = {}) {
  const el = $('preview-placeholder');
  el.hidden = text === null;
  el.classList.toggle('busy', busy);
  if (text !== null) $('preview-message').textContent = text;
}

function setAddress(href) {
  previewHref = href;
  if (document.activeElement !== $('url')) $('url').value = href;
  $('open').href = href;
}

function showPreview(url, href = url) {
  previewUrl = url;
  $('url').disabled = false;
  setAddress(href);
  $('preview').src = href;
  placeholder(null);
}

function clearPreview(text, opts) {
  previewUrl = previewHref = '';
  $('url').value = '';
  $('url').disabled = true;
  $('open').removeAttribute('href');
  $('preview').src = 'about:blank';
  placeholder(text, opts);
}

$('reload').onclick = () => previewHref && ($('preview').src = previewHref);

// Address bar: a full URL, or a path resolved against the server's root ("/api", "api?x=1").
$('url').addEventListener('keydown', (e) => {
  if (!previewUrl) return;
  if (e.key === 'Escape') {
    $('url').value = previewHref;
    $('url').blur();
  } else if (e.key === 'Enter') {
    const v = $('url').value.trim();
    let href;
    try {
      href = /^https?:\/\//i.test(v) ? new URL(v).href : new URL(v.replace(/^\/+/, ''), previewUrl).href;
    } catch {
      return status(`invalid address "${v}"`);
    }
    $('url').blur();
    showPreview(previewUrl, href);
  }
});
$('url').addEventListener('blur', () => ($('url').value = previewHref));
// Follow navigation inside the preview (links, redirects): it is same-origin, so readable.
$('preview').addEventListener('load', () => {
  try {
    const href = $('preview').contentWindow.location.href;
    if (previewUrl && href.startsWith(previewUrl.replace(/\/$/, ''))) setAddress(href);
  } catch {}
});

// ---------------------------------------------------------------------------
// The container. A template switch tears it down and boots a fresh one, so nothing from the
// previous project (servers, watchers, background jobs, preview URLs) survives. The editor,
// explorer and terminals talk to `container`, which always forwards to the current instance.
// ---------------------------------------------------------------------------
let wc = null;
const container = new Proxy(
  {},
  {
    get(_, key) {
      if (!wc) throw new Error('WebContainer is restarting');
      const v = wc[key];
      return typeof v === 'function' ? v.bind(wc) : v;
    },
  },
);

async function boot() {
  const t0 = performance.now();
  const instance = await WebContainer.boot({ languages: [python(), ruby(), php(), java()] });
  instance.on('server-ready', (port, url) => {
    if (instance !== wc) return;
    showPreview(url);
    status(`server ready on :${port}`, true);
    layout.badge('preview');
  });
  instance.on('port', (port, type, url) => {
    if (instance !== wc || type !== 'close' || url !== previewUrl) return;
    status(`port ${port} closed`);
    clearPreview(`The server on port ${port} stopped. Start it again in the terminal.`);
  });
  wc = instance;
  window.wc = instance; // handy for poking around in devtools
  attachTerminals(container);
  return Math.round(performance.now() - t0);
}

placeholder('Booting WebContainer…', { busy: true });
let bootMs;
try {
  bootMs = await boot();
} catch (e) {
  status('boot failed');
  placeholder('WebContainer failed to boot (see the terminal).');
  showError(e.message);
  throw e;
}
status(`booted in ${bootMs} ms`, true);
initTerminals(container);

const editor = createEditor({
  wc: container,
  status,
  onDirtyChange: () => explorer?.decorate(),
  onDownload: (path) => explorer.download(path),
  onQuickOpen: () => quickOpen.show(),
});
const quickOpen = createQuickOpen({
  wc: container,
  open: (path) => {
    explorer.openFile(path, !narrow.matches);
    layout.setView('editor');
  },
  recent: () => editor.openPaths.reverse(),
});
const explorer = createExplorer({
  wc: container,
  status,
  editor,
  // Opening a computer folder replaces the project: stop whatever runs in the first terminal.
  onReplaceProject: async () => {
    editor.closeAll();
    if (tabs[0]?.writer) await tabs[0].writer.write('\x03');
  },
});
window.demo = { tabs, newTab, closeTab, selectTab, editor, explorer, loadTemplate, layout, quickOpen };

// Narrow screens: opening a file from the tree switches to the editor.
$('tree').addEventListener('click', (e) => {
  const li = e.target.closest('li.row');
  if (narrow.matches && li?.dataset.path && !li.dataset.dir && !e.target.closest('.more')) layout.setView('editor');
});

let switching = false;
let booted = false; // the first template loads into the container booted above
let loaded = null; // key of the template currently loaded

async function loadTemplate(name) {
  const t = templates[name];
  if (!t) return status(`unknown template "${name}"`);
  if (switching) return;
  const dirty = editor.dirtyPaths();
  if (dirty.length && !confirm(`Discard unsaved changes in ${dirty.join(', ')}?`)) {
    if (loaded) showTemplate(loaded);
    return;
  }
  const label = t.label ?? name;
  showTemplate(name);
  switching = true;
  const controls = [$('load'), $('template'), $('language')];
  for (const c of controls) c.disabled = true;
  try {
    status(`loading ${label}…`);
    let files;
    try {
      files = await fetchTemplate(name);
    } catch (e) {
      console.error(e);
      if (loaded) showTemplate(loaded);
      return status(`could not load template "${name}": ${e.message}`);
    }
    // Full switch: stop everything and start over in a fresh container.
    editor.closeAll();
    explorer.reset();
    if (booted) {
      clearPreview(`Restarting WebContainer for ${label}…`, { busy: true });
      closeAllTabs();
      wc.teardown();
      wc = null;
      const ms = await boot();
      status(`rebooted in ${ms} ms`, true);
    }
    booted = true;
    if (t.command && t.server !== false) clearPreview(`Starting ${label}… the preview appears when its server is ready.`, { busy: true });
    else clearPreview('This template starts no web server: its output is in the terminal. Run a server there to preview it.');
    await wc.mount(files);
    loaded = name;
    await explorer.render();
    status(`loaded ${label}`, true);
    const open = t.open ?? ['package.json', 'README.md'].find((f) => f in files) ?? Object.keys(files).find((f) => files[f].file);
    if (open) await explorer.openFile(open);
    const url = new URL(location.href);
    if (url.searchParams.get('template') !== name) {
      url.searchParams.set('template', name);
      history.replaceState(null, '', url);
    }
    if (!tabs.length) await newTab();
    // Run the template's start command in the first terminal.
    if (t.command) await runInFirstTab(t.command);
  } catch (e) {
    console.error(e);
    status(`switching to ${label} failed: ${e.message}`);
    clearPreview(`Switching to ${label} failed: ${e.message}`);
  } finally {
    switching = false;
    for (const c of controls) c.disabled = false;
  }
}

// Picking a language loads its first template (Node.js: the default one).
const firstOf = (language) => (language === 'nodejs' && 'express' in templates ? 'express' : Object.keys(templates).find((k) => languageOf(k) === language));
$('language').addEventListener('change', () => loadTemplate(firstOf($('language').value)));
// Picking a template loads it; the restart button reloads the current one from scratch.
$('template').addEventListener('change', () => loadTemplate($('template').value));
$('load').onclick = () => loadTemplate($('template').value);

const requested = new URLSearchParams(location.search).get('template');
const initial = Object.hasOwn(templates, requested) ? requested : firstOf('nodejs');
await loadTemplate(initial);
setInterval(() => {
  if (document.visibilityState !== 'visible' || switching) return;
  explorer.render();
  editor.syncAll();
}, 4000);
