// Small UI helpers: codicon glyphs (the font ships with Monaco), a context menu and a modal chooser.

const CODICONS = {
  'new-file': 0xea7f, 'new-folder': 0xea80, 'cloud-upload': 0xeac3, 'folder-library': 0xebdf,
  'folder-opened': 0xeaf7, 'save-all': 0xeb49, refresh: 0xeb37, 'collapse-all': 0xeac5,
  eye: 0xea70, 'eye-closed': 0xeae7, ellipsis: 0xea7c, 'chevron-right': 0xeab6, 'chevron-down': 0xeab4,
  file: 0xea7b, folder: 0xea83, 'file-binary': 0xeae8, trash: 0xea81, edit: 0xea73, download: 0xec74,
  'go-to-file': 0xea94, github: 0xea84, package: 0xeb29, lock: 0xea75, json: 0xeb0f, markdown: 0xeb1d,
  code: 0xeac4, 'symbol-color': 0xeb5c, 'file-media': 0xeaea, 'source-control': 0xea68, key: 0xeb11,
  database: 0xeace, gear: 0xeaf8, terminal: 0xea85, 'file-text': 0xec5e, law: 0xeb12, 'file-zip': 0xeaef, 'file-pdf': 0xeaeb,
  close: 0xea76, 'circle-filled': 0xea71, save: 0xeb4b, 'word-wrap': 0xeb80, sync: 0xea77, 'sync-ignored': 0xeb9f,
  files: 0xeaf0, globe: 0xeb01, 'link-external': 0xeb14, 'debug-restart': 0xead2, search: 0xea6d, keyboard: 0xea65,
};

// File-type icons for the tree: [codicon or short text badge, color]. Exact names win over
// patterns, patterns over extensions.
const FILE_NAMES = {
  'package.json': ['package', '#e05d44'],
  'requirements.txt': ['package', '#3572a5'], 'pyproject.toml': ['package', '#3572a5'], gemfile: ['package', '#cc342d'], 'gemfile.lock': ['lock', '#8b95a3'],
  'composer.json': ['package', '#777bb3'], 'composer.lock': ['lock', '#8b95a3'],
  'package-lock.json': ['lock', '#8b95a3'], 'yarn.lock': ['lock', '#8b95a3'], 'pnpm-lock.yaml': ['lock', '#8b95a3'], 'bun.lock': ['lock', '#8b95a3'],
  '.gitignore': ['source-control', '#f1502f'], _gitignore: ['source-control', '#f1502f'], '.gitattributes': ['source-control', '#f1502f'],
  '.npmrc': ['gear', '#e05d44'], '.editorconfig': ['gear', '#8b95a3'], dockerfile: ['gear', '#2496ed'],
  license: ['law', '#d0b344'], 'license.md': ['law', '#d0b344'], 'license.txt': ['law', '#d0b344'],
};
const FILE_PATTERNS = [
  [/^\.env(\..*)?$/, ['key', '#e5c07b']],
  [/^(ts|js)config(\..*)?\.json$/, ['gear', '#3178c6']],
  [/(^|\.)(config|rc)\.[cm]?[jt]s$|^\.[\w-]+rc(\.json)?$/, ['gear', '#8b95a3']],
  [/\.d\.[cm]?ts$/, ['TS', '#3178c6']],
];
const FILE_EXTS = {
  js: ['JS', '#e8d44d'], mjs: ['JS', '#e8d44d'], cjs: ['JS', '#e8d44d'],
  ts: ['TS', '#3178c6'], mts: ['TS', '#3178c6'], cts: ['TS', '#3178c6'],
  jsx: ['JSX', '#61dafb'], tsx: ['TSX', '#61dafb'],
  vue: ['V', '#41b883'], svelte: ['S', '#ff3e00'], astro: ['A', '#ff5d01'],
  json: ['json', '#cbcb41'], jsonc: ['json', '#cbcb41'], json5: ['json', '#cbcb41'],
  md: ['markdown', '#519aba'], mdx: ['markdown', '#519aba'],
  html: ['code', '#e37933'], htm: ['code', '#e37933'],
  css: ['symbol-color', '#42a5f5'], scss: ['symbol-color', '#f55385'], sass: ['symbol-color', '#f55385'], less: ['symbol-color', '#4b79bf'],
  png: ['file-media', '#a074c4'], jpg: ['file-media', '#a074c4'], jpeg: ['file-media', '#a074c4'], gif: ['file-media', '#a074c4'],
  webp: ['file-media', '#a074c4'], avif: ['file-media', '#a074c4'], ico: ['file-media', '#a074c4'], bmp: ['file-media', '#a074c4'],
  svg: ['file-media', '#ffb13b'],
  yaml: ['gear', '#cb171e'], yml: ['gear', '#cb171e'], toml: ['gear', '#9c4221'], ini: ['gear', '#8b95a3'],
  sh: ['terminal', '#89e051'], bash: ['terminal', '#89e051'],
  txt: ['file-text', '#8b95a3'], log: ['file-text', '#8b95a3'],
  zip: ['file-zip', '#8b95a3'], gz: ['file-zip', '#8b95a3'], tgz: ['file-zip', '#8b95a3'], tar: ['file-zip', '#8b95a3'],
  pdf: ['file-pdf', '#e05d44'], wasm: ['file-binary', '#654ff0'],
  py: ['PY', '#3572a5'], rb: ['RB', '#cc342d'], ru: ['RB', '#cc342d'], erb: ['code', '#cc342d'], php: ['PHP', '#777bb3'],
  java: ['J', '#e76f00'], class: ['file-binary', '#e76f00'], jar: ['file-zip', '#e76f00'], sqlite: ['database', '#8b95a3'], db: ['database', '#8b95a3'], rs: ['RS', '#dea584'], go: ['GO', '#00add8'],
};

/** Icon element for a file (by name), coloured by type; falls back to the generic file glyph. */
export function fileIcon(name, className = '') {
  const lower = name.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const [glyph, color] =
    FILE_NAMES[lower] ?? FILE_PATTERNS.find(([re]) => re.test(lower))?.[1] ?? FILE_EXTS[ext] ?? ['file', ''];
  let el;
  if (glyph in CODICONS) {
    el = icon(glyph, className);
  } else {
    // Short text badge (JS, TS, V…) for languages codicons have no glyph for.
    el = document.createElement('span');
    el.className = `ci badge ${className}`.trim();
    el.setAttribute('aria-hidden', 'true');
    el.dataset.len = String(glyph.length);
    el.textContent = glyph;
  }
  if (color) el.style.color = color;
  return el;
}

/** A `<span>` rendering a codicon by name. */
export function icon(name, className = '') {
  const el = document.createElement('span');
  el.className = `ci ${className}`.trim();
  el.setAttribute('aria-hidden', 'true');
  el.textContent = String.fromCodePoint(CODICONS[name] ?? 0x20);
  return el;
}

let openMenu = null;
export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}
addEventListener('pointerdown', (e) => openMenu && !openMenu.contains(e.target) && closeMenu(), true);
addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());
addEventListener('blur', closeMenu);
addEventListener('resize', closeMenu);

/**
 * Show a context menu at (x, y). `items`: `{ label, icon?, danger?, disabled?, run }` or `'-'`.
 */
export function showMenu(x, y, items) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    if (item === '-') {
      menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }));
      continue;
    }
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitem');
    b.className = item.danger ? 'danger' : '';
    b.disabled = !!item.disabled;
    b.append(icon(item.icon || ''), Object.assign(document.createElement('span'), { textContent: item.label }));
    b.onclick = () => {
      closeMenu();
      item.run();
    };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  openMenu = menu;
  menu.querySelector('button:not(:disabled)')?.focus();
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const list = [...menu.querySelectorAll('button:not(:disabled)')];
    const i = list.indexOf(document.activeElement);
    list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length]?.focus();
  });
}

/**
 * Modal chooser built on `<dialog>`. Resolves with the chosen button's `value`, or `null` when
 * dismissed (Escape / Cancel).
 */
export function choose(title, message, buttons) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'chooser';
    const h = Object.assign(document.createElement('h3'), { textContent: title });
    const p = Object.assign(document.createElement('p'), { textContent: message });
    const row = document.createElement('div');
    row.className = 'chooser-buttons';
    for (const btn of [...buttons, { label: 'Cancel', value: null }]) {
      const b = Object.assign(document.createElement('button'), { textContent: btn.label, className: btn.primary ? 'primary' : '' });
      b.dataset.value = btn.value ?? '';
      b.onclick = () => {
        dlg.close();
        resolve(btn.value);
      };
      row.appendChild(b);
    }
    dlg.append(h, p, row);
    dlg.addEventListener('cancel', () => resolve(null));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.appendChild(dlg);
    dlg.showModal();
    row.querySelector('.primary')?.focus();
  });
}
