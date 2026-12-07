// Page layout: draggable splitters between the panes on wide screens (sizes persist in
// localStorage), and a single-pane view with a bottom tab bar on narrow screens.

const $ = (id) => document.getElementById(id);
export const narrow = matchMedia('(max-width: 768px)');
const KEY = 'owc.layout';

// splitter id → [CSS variable, axis, min size, size of the pane from the pointer position]
const SPLITS = {
  'split-files': ['--files-w', 'x', 150, (r, e) => e.clientX - r.left],
  'split-preview': ['--preview-w', 'x', 240, (r, e) => r.right - e.clientX],
  'split-term': ['--term-h', 'y', 80, (r, e) => r.bottom - e.clientY],
};
// Space always left for the panes the splitter doesn't size (the editor, the top row).
const REST = { x: 260, y: 120 };

export function initLayout({ onView = () => {} } = {}) {
  const main = document.querySelector('main');
  let sizes = {};
  try {
    sizes = JSON.parse(localStorage.getItem(KEY)) ?? {};
  } catch {}

  const PANES = { 'split-files': 'pane-files', 'split-preview': 'pane-preview', 'split-term': 'pane-terminal' };
  const paneSize = (id) => {
    const r = $(PANES[id]).getBoundingClientRect();
    return SPLITS[id][1] === 'y' ? r.height : r.width;
  };
  function clamp(id, size) {
    const [, axis, min] = SPLITS[id];
    const r = main.getBoundingClientRect();
    let max = axis === 'y' ? r.height - REST.y : r.width - REST.x;
    // The two vertical splitters share the width.
    if (id === 'split-files') max -= paneSize('split-preview');
    if (id === 'split-preview') max -= paneSize('split-files');
    return Math.round(Math.max(min, Math.min(size, max)));
  }
  function apply(id, size) {
    const [name] = SPLITS[id];
    if (size == null) main.style.removeProperty(name);
    else main.style.setProperty(name, `${clamp(id, size)}px`);
  }
  const save = () => localStorage.setItem(KEY, JSON.stringify(sizes));
  const applyAll = () => {
    if (narrow.matches) return;
    for (const id of Object.keys(SPLITS)) apply(id, sizes[id]);
  };
  applyAll();
  addEventListener('resize', applyAll);

  for (const [id, [, axis, , sizeAt]] of Object.entries(SPLITS)) {
    const el = $(id);
    el.tabIndex = 0;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing', `resizing-${axis}`);
      const move = (ev) => apply(id, (sizes[id] = sizeAt(main.getBoundingClientRect(), ev)));
      const up = () => {
        el.removeEventListener('pointermove', move);
        document.body.classList.remove('resizing', `resizing-${axis}`);
        sizes[id] = Math.round(paneSize(id));
        save();
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up, { once: true });
      el.addEventListener('pointercancel', up, { once: true });
    });
    el.addEventListener('dblclick', () => {
      delete sizes[id];
      apply(id, null);
      save();
    });
    // Arrow keys nudge a focused splitter.
    el.addEventListener('keydown', (e) => {
      const grow = { x: { ArrowRight: 1, ArrowLeft: -1 }, y: { ArrowUp: 1, ArrowDown: -1 } }[axis][e.key];
      if (!grow) return;
      e.preventDefault();
      // The preview splitter sizes the pane to its right: moving right shrinks it.
      const dir = id === 'split-preview' ? -grow : grow;
      sizes[id] = clamp(id, paneSize(id) + dir * 24);
      apply(id, sizes[id]);
      save();
    });
  }

  // -------------------------------------------------------------------------
  // Narrow screens: one pane at a time, picked in the bottom tab bar.
  // -------------------------------------------------------------------------
  const nav = $('mobile-nav');
  const buttons = [...nav.querySelectorAll('button[data-view]')];
  function setView(view) {
    if (document.body.dataset.view === view) return;
    document.body.dataset.view = view;
    for (const b of buttons) {
      const on = b.dataset.view === view;
      if (on) b.classList.remove('badge');
      b.setAttribute('aria-current', on ? 'page' : 'false');
    }
    onView(view);
  }
  /** Flag a view in the tab bar (e.g. the preview when a server becomes ready). */
  function badge(view, on = true) {
    if (on && (!narrow.matches || document.body.dataset.view === view)) return;
    nav.querySelector(`[data-view="${view}"]`)?.classList.toggle('badge', on);
  }
  for (const b of buttons) b.onclick = () => setView(b.dataset.view);
  const initial = document.body.dataset.view || 'editor';
  document.body.dataset.view = '';
  setView(initial);
  narrow.addEventListener('change', applyAll);

  return {
    setView,
    badge,
    get view() {
      return document.body.dataset.view;
    },
  };
}
