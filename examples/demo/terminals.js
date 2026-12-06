// Terminal tabs: each tab owns an xterm instance and its own jsh process.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

const $ = (id) => document.getElementById(id);

export const TERM_OPTIONS = {
  convertEol: false,
  cursorBlink: true,
  fontFamily: "'Cascadia Code', Menlo, Monaco, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'Courier New', monospace",
  fontSize: 13,
  theme: { background: '#0b0e12', foreground: '#d6dde6', cursor: '#6cb6ff' },
};

let wc;
export const tabs = [];
let activeTab = null;
let tabSeq = 0;

export function initTerminals(container) {
  wc = container;
  $('new-tab').onclick = () => wc && newTab();
  new ResizeObserver(() => fitTab(activeTab)).observe($('term'));
}

/** Show a fatal error in the terminal area (e.g. when the container fails to boot). */
export function showError(message) {
  const term = new Terminal(TERM_OPTIONS);
  term.open($('term'));
  term.writeln(`\x1b[31m${message}\x1b[0m`);
}

export async function newTab({ focus = true } = {}) {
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
  if (tab.closed) {
    tab.shell.kill(); // closed (e.g. by a template switch) while the shell was starting
    return tab;
  }
  tab.shell.output.pipeTo(new WritableStream({ write: (d) => term.write(d) })).catch(() => {});
  tab.writer = tab.shell.input.getWriter();
  term.onData((d) => tab.writer.write(d).catch(() => {}));
  tab.shell.exit.then(() => {
    // `exit` in a shell closes its tab, like most terminal apps.
    if (!tab.closed) closeTab(tab);
  });
  return tab;
}

export function selectTab(tab) {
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

/**
 * Close every terminal (killing its shell) and detach from the container, e.g. before tearing
 * it down. `attachTerminals()` binds the next container; until then no new tab is opened.
 */
export function closeAllTabs() {
  wc = null;
  for (const tab of [...tabs]) closeTab(tab);
}

export function attachTerminals(container) {
  wc = container;
}

export function closeTab(tab) {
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
  if (!tabs.length && wc) newTab(); // always keep one terminal around
}

/** Run a command in the first terminal: ^C stops whatever runs there, ^U clears half-typed input. */
export async function runInFirstTab(command) {
  let tab = tabs[0];
  if (!tab?.writer) tab = await newTab();
  selectTab(tab);
  await tab.writer.write('\x03');
  await new Promise((r) => setTimeout(r, 150));
  await tab.writer.write('\x15' + command + '\r');
}
