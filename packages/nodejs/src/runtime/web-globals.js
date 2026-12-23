// Web platform globals that Node 25/26 provides and the worker either lacks or must not expose
// as-is: Web Storage (`Storage`, `sessionStorage`, `localStorage`), `QuotaExceededError`, and
// fallbacks for `ErrorEvent` / `CloseEvent`.
import { sysRaw, textDecoder, textEncoder } from './rt.js';
import process from './process-core.js';

const itemsOf = new WeakMap(); // Storage -> Map (kept off the object: its own keys are the items)
const persistOf = new WeakMap();
const targetOf = new WeakMap(); // proxy -> Storage
const st = (s) => targetOf.get(s) ?? s;
const items = (s) => {
  const m = itemsOf.get(st(s));
  if (!m) throw new TypeError('Illegal invocation');
  return m;
};
const persist = (s) => persistOf.get(st(s))?.();
let constructing = false;

function illegalConstructor() {
  const e = new Error('Illegal constructor');
  e.code = 'ERR_ILLEGAL_CONSTRUCTOR';
  return e;
}

/** Node 26 `Storage`: items are reachable as properties too (`storage.key = v`, `Object.keys`). */
export class Storage {
  constructor() {
    if (!constructing) throw illegalConstructor();
  }
  get length() {
    return items(this).size;
  }
  key(index) {
    const k = [...items(this).keys()][Number(index) >>> 0];
    return k === undefined ? null : k;
  }
  getItem(key) {
    const v = items(this).get(String(key));
    return v === undefined ? null : v;
  }
  setItem(key, value) {
    items(this).set(String(key), String(value));
    persist(this);
  }
  removeItem(key) {
    if (items(this).delete(String(key))) persist(this);
  }
  clear() {
    if (items(this).size === 0) return;
    items(this).clear();
    persist(this);
  }
}

function createStorage(map, onChange) {
  constructing = true;
  let target;
  try {
    target = new Storage();
  } finally {
    constructing = false;
  }
  itemsOf.set(target, map);
  if (onChange) persistOf.set(target, onChange);
  const isItem = (t, k) => typeof k === 'string' && !(k in Storage.prototype) && map.has(k);
  const proxy = new Proxy(target, {
    get(t, k) {
      if (isItem(t, k)) return map.get(k);
      return Reflect.get(t, k, t);
    },
    set(t, k, v) {
      if (typeof k === 'symbol') return Reflect.set(t, k, v);
      t.setItem(k, v);
      return true;
    },
    has(t, k) {
      return isItem(t, k) || k in t;
    },
    deleteProperty(t, k) {
      if (typeof k === 'string') t.removeItem(k);
      return true;
    },
    ownKeys() {
      return [...map.keys()];
    },
    getOwnPropertyDescriptor(t, k) {
      if (isItem(t, k)) return { value: map.get(k), writable: true, enumerable: true, configurable: true };
      return undefined;
    },
    defineProperty(t, k, d) {
      if (typeof k === 'symbol') return Reflect.defineProperty(t, k, d);
      t.setItem(k, d.value);
      return true;
    },
  });
  targetOf.set(proxy, target);
  return proxy;
}

/** `localStorage` persisted to a VFS file (`--localstorage-file`; JSON here, SQLite in Node). */
function fileStorage(path) {
  const abs = path.startsWith('/') ? path : (process.cwd() === '/' ? '' : process.cwd()) + '/' + path;
  const map = new Map();
  try {
    const data = JSON.parse(textDecoder.decode(sysRaw('readFile', { path: abs }).bin));
    for (const [k, v] of Object.entries(data)) map.set(k, String(v));
  } catch {}
  return createStorage(map, () => {
    try {
      sysRaw('writeFile', { path: abs, flag: 'w' }, textEncoder.encode(JSON.stringify(Object.fromEntries(map))));
    } catch {}
  });
}

function defineEventFallback(g, name, init) {
  if (typeof g[name] === 'function') return;
  const C = class extends Event {
    constructor(type, dict = {}) {
      super(type, dict);
      for (const [k, def] of Object.entries(init)) Object.defineProperty(this, k, { value: dict[k] ?? def, enumerable: true });
    }
  };
  Object.defineProperty(C, 'name', { value: name });
  Object.defineProperty(g, name, { value: C, writable: true, configurable: true });
}

/** @param {{ localStorageFile?: string|null }} opts */
export function installWebGlobals(g, opts = {}) {
  const define = (name, desc) => Object.defineProperty(g, name, { configurable: true, enumerable: false, ...desc });
  define('Storage', { value: Storage, writable: true });
  let session;
  define('sessionStorage', {
    get: () => (session ??= createStorage(new Map())),
    set(v) {
      define('sessionStorage', { value: v, writable: true });
    },
  });
  let local;
  let warned = false;
  define('localStorage', {
    get() {
      if (opts.localStorageFile) return (local ??= fileStorage(opts.localStorageFile));
      if (!warned) {
        warned = true;
        process.emitWarning('localStorage is not available because --localstorage-file was not provided.', 'ExperimentalWarning');
      }
      return undefined;
    },
    set(v) {
      define('localStorage', { value: v, writable: true });
    },
  });

  if (typeof g.QuotaExceededError !== 'function' && typeof g.DOMException === 'function') {
    class QuotaExceededError extends DOMException {
      #quota;
      #requested;
      constructor(message = '', options = {}) {
        super(message, 'QuotaExceededError');
        this.#quota = options?.quota ?? null;
        this.#requested = options?.requested ?? null;
      }
      get quota() {
        return this.#quota;
      }
      get requested() {
        return this.#requested;
      }
    }
    define('QuotaExceededError', { value: QuotaExceededError, writable: true });
  }
  defineEventFallback(g, 'ErrorEvent', { message: '', filename: '', lineno: 0, colno: 0, error: undefined });
  defineEventFallback(g, 'CloseEvent', { wasClean: false, code: 0, reason: '' });
}
