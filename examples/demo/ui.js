// Small UI helpers: codicon glyphs (the font ships with Monaco), a context menu and a modal chooser.

const CODICONS = {
  'new-file': 0xea7f, 'new-folder': 0xea80, 'cloud-upload': 0xeac3, 'folder-library': 0xebdf,
  'folder-opened': 0xeaf7, 'save-all': 0xeb49, refresh: 0xeb37, 'collapse-all': 0xeac5,
  eye: 0xea70, 'eye-closed': 0xeae7, ellipsis: 0xea7c, 'chevron-right': 0xeab6, 'chevron-down': 0xeab4,
  file: 0xea7b, folder: 0xea83, 'file-binary': 0xeae8, trash: 0xea81, edit: 0xea73, download: 0xec74,
  'go-to-file': 0xea94,
};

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
