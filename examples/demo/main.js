// OpenWebContainer demo: a tiny in-browser IDE (files, Monaco editor, terminals, live preview).
import { WebContainer } from './openwebcontainer.js';
import { templates, fetchTemplate } from './templates.js';
import { tabs, newTab, closeTab, selectTab, initTerminals, showError, runInFirstTab } from './terminals.js';
import { createEditor } from './editor.js';
import { createExplorer } from './explorer.js';

const $ = (id) => document.getElementById(id);
const status = (text, ok = false) => {
  $('status').textContent = text;
  $('status').title = text;
  $('status').classList.toggle('ok', ok);
};

/** Fill the template <select> from templates.js (`label`, optional `group` → <optgroup>). */
function populateTemplates(select) {
  const groups = new Map();
  for (const [key, t] of Object.entries(templates)) {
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
}
populateTemplates($('template'));

let wc;
const t0 = performance.now();
try {
  wc = await WebContainer.boot();
} catch (e) {
  status('boot failed');
  showError(e.message);
  throw e;
}
window.wc = wc; // handy for poking around in devtools
status(`booted in ${Math.round(performance.now() - t0)} ms`, true);
initTerminals(wc);

const editor = createEditor({
  wc,
  status,
  onDirtyChange: () => explorer?.decorate(),
  onDownload: (path) => explorer.download(path),
});
const explorer = createExplorer({
  wc,
  status,
  editor,
  // Opening a computer folder replaces the project: stop whatever runs in the first terminal.
  onReplaceProject: async () => {
    editor.closeAll();
    if (tabs[0]?.writer) await tabs[0].writer.write('\x03');
  },
});
window.demo = { tabs, newTab, closeTab, selectTab, editor, explorer, loadTemplate };

wc.on('server-ready', (port, url) => {
  $('url').value = url;
  $('open').href = url;
  $('preview').src = url;
  status(`server ready on :${port}`, true);
});
wc.on('port', (port, type) => {
  if (type === 'close' && $('url').value.includes(`-${port}/`)) status(`port ${port} closed`);
});
await newTab();

$('reload').onclick = () => ($('preview').src = $('url').value || 'about:blank');

async function loadTemplate(name) {
  const t = templates[name];
  if (!t) return status(`unknown template "${name}"`);
  const dirty = editor.dirtyPaths();
  if (dirty.length && !confirm(`Discard unsaved changes in ${dirty.join(', ')}?`)) return;
  status(`loading ${t.label ?? name}…`);
  let files;
  try {
    files = await fetchTemplate(name);
  } catch (e) {
    console.error(e);
    return status(`could not load template "${name}": ${e.message}`);
  }
  editor.closeAll();
  explorer.reset();
  await wc.fs.rm('.', { recursive: true, force: true }).catch(() => {});
  await wc.fs.mkdir('.', { recursive: true });
  await wc.mount(files);
  await explorer.render();
  status(`loaded ${t.label ?? name}`, true);
  const open = t.open ?? ['package.json', 'README.md'].find((f) => f in files) ?? Object.keys(files).find((f) => files[f].file);
  if (open) await explorer.openFile(open);
  const url = new URL(location.href);
  if (url.searchParams.get('template') !== name) {
    url.searchParams.set('template', name);
    history.replaceState(null, '', url);
  }
  // Run the template's start command in the first terminal (stopping a previous server).
  if (t.command) await runInFirstTab(t.command);
}

$('load').onclick = () => loadTemplate($('template').value);

const requested = new URLSearchParams(location.search).get('template');
const initial = requested in templates ? requested : 'express' in templates ? 'express' : Object.keys(templates)[0];
$('template').value = initial;
await loadTemplate(initial);
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  explorer.render();
  editor.syncAll();
}, 4000);
