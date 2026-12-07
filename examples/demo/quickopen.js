// Quick open (Ctrl/⌘+P): a fuzzy file finder over the project (node_modules and .git skipped).
import { fileIcon } from './ui.js';
import { join, basename, dirname, SKIP_DIRS } from './fsutil.js';

const MAX_FILES = 5000;
const MAX_RESULTS = 60;

/** Fuzzy match: every query char in order. Returns [score, matched indexes] or null. */
function match(path, query) {
  if (!query) return [0, []];
  const lower = path.toLowerCase();
  const base = lower.lastIndexOf('/') + 1;
  const hits = [];
  let score = 0;
  let from = 0;
  for (const ch of query) {
    const i = lower.indexOf(ch, from);
    if (i < 0) return null;
    // Consecutive runs, matches in the file name and at word starts score higher.
    if (i === from && hits.length) score += 4;
    if (i >= base) score += 3;
    if (i === 0 || '/._-'.includes(lower[i - 1])) score += 2;
    score -= (i - from) * 0.05;
    hits.push(i);
    from = i + 1;
  }
  return [score - path.length * 0.01, hits];
}

function highlight(text, hits, offset) {
  const frag = document.createDocumentFragment();
  let run = '';
  let marked = false;
  const flush = () => {
    if (!run) return;
    frag.append(marked ? Object.assign(document.createElement('b'), { textContent: run }) : run);
    run = '';
  };
  for (let i = 0; i < text.length; i++) {
    const m = hits.includes(i + offset);
    if (m !== marked) {
      flush();
      marked = m;
    }
    run += text[i];
  }
  flush();
  return frag;
}

export function createQuickOpen({ wc, open, recent = () => [] }) {
  let dlg = null;

  async function listFiles() {
    const files = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await wc.fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (files.length >= MAX_FILES) return;
        const path = join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && e.name !== '.git') await walk(path);
        } else {
          files.push(path);
        }
      }
    };
    await walk('.');
    return files.sort();
  }

  async function show() {
    if (dlg) return dlg.querySelector('input').focus();
    dlg = document.createElement('dialog');
    dlg.className = 'quick-open';
    const input = Object.assign(document.createElement('input'), {
      placeholder: 'Search files by name…',
      spellcheck: false,
      autocomplete: 'off',
    });
    input.setAttribute('aria-label', 'Search files');
    input.setAttribute('autocapitalize', 'off');
    const list = document.createElement('ul');
    list.setAttribute('role', 'listbox');
    dlg.append(input, list);
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => {
      dlg.remove();
      dlg = null;
    });
    // Click on the backdrop closes.
    dlg.addEventListener('click', (e) => e.target === dlg && dlg.close());
    dlg.showModal();

    let files = recent();
    let results = [];
    let sel = 0;
    const update = () => {
      const q = input.value.trim().toLowerCase().replace(/\s+/g, '');
      const order = new Map(recent().map((p, i) => [p, i]));
      results = files
        .map((path) => [path, match(path, q)])
        .filter(([, m]) => m)
        .sort((a, b) => (q ? b[1][0] - a[1][0] : (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9) || a[0].localeCompare(b[0])))
        .slice(0, MAX_RESULTS);
      sel = Math.min(sel, Math.max(0, results.length - 1));
      list.replaceChildren(
        ...results.map(([path, [, hits]], i) => {
          const li = document.createElement('li');
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', String(i === sel));
          li.dataset.path = path;
          const name = basename(path);
          const dir = dirname(path);
          const offset = path.length - name.length;
          li.append(
            fileIcon(name),
            Object.assign(document.createElement('span'), { className: 'qo-name' }),
            Object.assign(document.createElement('span'), { className: 'qo-dir', textContent: dir === '.' ? '' : dir }),
          );
          li.querySelector('.qo-name').append(highlight(name, hits, offset));
          return li;
        }),
      );
      if (!results.length) list.append(Object.assign(document.createElement('li'), { className: 'qo-empty', textContent: files.length ? 'No matching files' : 'Loading…' }));
      list.children[sel]?.scrollIntoView({ block: 'nearest' });
    };
    const pick = (path) => {
      dlg.close();
      if (path) open(path);
    };
    input.addEventListener('input', () => {
      sel = 0;
      update();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!results.length) return;
        sel = (sel + (e.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
        update();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        pick(results[sel]?.[0]);
      }
    });
    list.addEventListener('click', (e) => pick(e.target.closest('li[data-path]')?.dataset.path));
    update();
    files = await listFiles();
    if (dlg) update();
  }

  return { show };
}
