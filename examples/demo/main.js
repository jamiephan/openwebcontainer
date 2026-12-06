// OpenWebContainer demo: a tiny in-browser IDE (files, editor, terminal, live preview).
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebContainer } from './openwebcontainer.js';
import { templates } from './templates.js';

const $ = (id) => document.getElementById(id);
const status = (text, ok = false) => {
  $('status').textContent = text;
  $('status').classList.toggle('ok', ok);
};

const TERM_OPTIONS = {
  convertEol: false,
  cursorBlink: true,
  fontFamily: "'Cascadia Code', Menlo, Monaco, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'Courier New', monospace",
  fontSize: 13,
  theme: { background: '#0b0e12', foreground: '#d6dde6', cursor: '#6cb6ff' },
};

let wc;
let current = null;

// ---------------------------------------------------------------------------
// Terminal tabs: each tab owns an xterm instance and its own jsh process.
// ---------------------------------------------------------------------------
const tabs = [];
let activeTab = null;
let tabSeq = 0;

async function newTab({ focus = true } = {}) {
  const id = ++tabSeq;
  const view = document.createElement('div');
  view.className = 'term-view';
  $('term').appendChild(view);

  const el = document.createElement('div');
  el.className = 'tab';
  el.setAttribute('role', 'tab');
  el.innerHTML = '<span class="tab-label"></span><button class="tab-close" title="Close terminal">×</button>';
  el.querySelector('.tab-label').textContent = `jsh ${id}`;
  $('tabs').appendChild(el);

  const term = new Terminal(TERM_OPTIONS);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(view);
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyT') {
      newTab();
      return false;
    }
    return true;
  });

  const tab = { id, term, fit, view, el, shell: null, writer: null, closed: false };
  tabs.push(tab);
  el.onclick = () => selectTab(tab);
  el.querySelector('.tab-close').onclick = (e) => {
    e.stopPropagation();
    closeTab(tab);
  };
  if (focus || !activeTab) selectTab(tab);
  else fit.fit();

  tab.shell = await wc.spawn('jsh', { terminal: { cols: term.cols, rows: term.rows } });
  tab.shell.output.pipeTo(new WritableStream({ write: (d) => term.write(d) })).catch(() => {});
  tab.writer = tab.shell.input.getWriter();
  term.onData((d) => tab.writer.write(d).catch(() => {}));
  tab.shell.exit.then(() => {
    // `exit` in a shell closes its tab, like most terminal apps.
    if (!tab.closed) closeTab(tab);
  });
  return tab;
}

function selectTab(tab) {
  activeTab = tab;
  for (const t of tabs) {
    const on = t === tab;
    t.view.classList.toggle('active', on);
    t.el.classList.toggle('active', on);
    t.el.setAttribute('aria-selected', String(on));
  }
  fitTab(tab);
  tab.term.focus();
  tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function fitTab(tab) {
  if (!tab || !tab.view.classList.contains('active')) return;
  tab.fit.fit();
  tab.shell?.resize({ cols: tab.term.cols, rows: tab.term.rows });
}

function closeTab(tab) {
  if (tab.closed) return;
  tab.closed = true;
  tab.shell?.kill();
  tab.term.dispose();
  tab.view.remove();
  tab.el.remove();
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  if (activeTab === tab) {
    activeTab = null;
    if (tabs.length) selectTab(tabs[Math.min(i, tabs.length - 1)]);
  }
  if (!tabs.length) newTab(); // always keep one terminal around
}

$('new-tab').onclick = () => newTab();
new ResizeObserver(() => fitTab(activeTab)).observe($('term'));

async function boot() {
  const t0 = performance.now();
  try {
    wc = await WebContainer.boot();
  } catch (e) {
    status('boot failed');
    const tab = { term: new Terminal(TERM_OPTIONS) };
    tab.term.open($('term'));
    tab.term.writeln(`\x1b[31m${e.message}\x1b[0m`);
    throw e;
  }
  window.wc = wc; // handy for poking around in devtools
  window.demo = { tabs, newTab, closeTab, selectTab };
  status(`booted in ${Math.round(performance.now() - t0)} ms`, true);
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
}

async function renderTree() {
  const out = [];
  const walk = async (dir, depth) => {
    let entries = await wc.fs.readdir(dir, { withFileTypes: true });
    entries = entries.filter((e) => e.name !== 'node_modules' && !e.name.startsWith('.'));
    entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = dir === '.' ? e.name : `${dir}/${e.name}`;
      out.push({ p, name: e.name, dir: e.isDirectory(), depth });
      if (e.isDirectory() && depth < 4) await walk(p, depth + 1);
    }
  };
  await walk('.', 0);
  $('tree').innerHTML = '';
  for (const f of out) {
    const li = document.createElement('li');
    li.textContent = `${f.dir ? '▸ ' : ''}${f.name}`;
    li.style.paddingLeft = `${10 + f.depth * 12}px`;
    li.className = f.dir ? 'dir' : f.p === current ? 'active' : '';
    if (!f.dir) li.onclick = () => openFile(f.p);
    $('tree').appendChild(li);
  }
}

async function openFile(p) {
  current = p;
  $('filename').textContent = p;
  $('code').value = await wc.fs.readFile(p, 'utf-8');
  renderTree();
}

async function save() {
  if (!current) return;
  await wc.fs.writeFile(current, $('code').value);
  status(`saved ${current}`, true);
}

$('code').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    save();
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    const el = e.target;
    const s = el.selectionStart;
    el.value = el.value.slice(0, s) + '  ' + el.value.slice(el.selectionEnd);
    el.selectionStart = el.selectionEnd = s + 2;
  }
});
$('refresh').onclick = renderTree;
$('reload').onclick = () => ($('preview').src = $('url').value || 'about:blank');

async function loadTemplate(name) {
  const t = templates[name];
  await wc.fs.rm('.', { recursive: true, force: true }).catch(() => {});
  await wc.fs.mkdir('.', { recursive: true });
  await wc.mount(t.files);
  await renderTree();
  await openFile(t.open);
  // Run the template's start command in the first terminal: ^C stops a server left over
  // from a previous template, ^U clears any half-typed input.
  let tab = tabs[0];
  if (!tab?.writer) tab = await newTab();
  selectTab(tab);
  await tab.writer.write('\x03');
  await new Promise((r) => setTimeout(r, 150));
  await tab.writer.write('\x15' + t.command + '\r');
}

$('load').onclick = () => loadTemplate($('template').value);

await boot();
const initial = new URLSearchParams(location.search).get('template') || 'express';
$('template').value = initial;
await loadTemplate(initial);
setInterval(() => document.visibilityState === 'visible' && renderTree(), 4000);
