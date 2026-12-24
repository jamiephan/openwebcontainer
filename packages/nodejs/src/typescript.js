// TypeScript type stripping (Node 23.6+ runs `.ts`/`.mts`/`.cts` files by default; Node 26 reports
// `process.features.typescript === 'strip'`).
//
// Node strips types with amaro (SWC compiled to WebAssembly) and so do we: the same package gives
// the same output, error codes and messages. amaro is ~3 MB, so it is not bundled; it is loaded on
// the kernel worker the first time a TypeScript file runs:
//   1. from the container's VFS if a project or global install of `amaro` exists (offline use),
//   2. otherwise from `typescript.amaroUrl` (default: jsDelivr), directly or through the owc-proxy.
//
// Both module systems use this one instance: CommonJS `require()` reaches it through the
// `stripTypes` host syscall (the worker blocks on Atomics while the host strips asynchronously),
// ES modules when the Service Worker requests a `.ts` file (see KernelHost._serveTypeScript in kernel-worker.js).

export const AMARO_VERSION = '1.3.0';
export const DEFAULT_AMARO_URL = `https://cdn.jsdelivr.net/npm/amaro@${AMARO_VERSION}/dist/internal.js`;

const VFS_CANDIDATES = (workdir) => [
  `${workdir}/node_modules/amaro/dist/internal.js`,
  '/usr/local/lib/node_modules/amaro/dist/internal.js',
];

export function isTypeScriptPath(p) {
  return /\.[cm]?ts$/.test(p) && !/\.d\.[cm]?ts$/.test(p);
}

/** Node's error for TS under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). */
export function nodeModulesError(filename) {
  return {
    name: 'Error',
    code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
    message: `Stripping types is currently unsupported for files under node_modules, for "${filename}"`,
  };
}

/** Map amaro's error objects to Node's (lib/internal/modules/typescript.js). */
function toNodeError(e) {
  switch (e?.code) {
    case 'UnsupportedSyntax':
      return { name: 'SyntaxError', code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX', message: e.message };
    case 'InvalidSyntax':
      return { name: 'SyntaxError', code: 'ERR_INVALID_TYPESCRIPT_SYNTAX', message: e.message };
    default:
      return { name: e?.name || 'Error', code: e?.code, message: String(e?.message ?? e) };
  }
}

function base64ToBytes(s) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Evaluate amaro's self-contained CommonJS bundle (in the kernel worker). */
function evaluateAmaro(source) {
  const shims = {
    util: { TextDecoder, TextEncoder },
    'node:buffer': { Buffer: { from: (s, enc) => (enc === 'base64' ? base64ToBytes(s) : new TextEncoder().encode(s)) } },
  };
  const require = (id) => {
    if (id in shims) return shims[id];
    throw new Error(`amaro: unexpected require('${id}')`);
  };
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', source + '\n//# sourceURL=amaro.js')(module, module.exports, require);
  if (typeof module.exports.transformSync !== 'function') throw new Error('amaro: transformSync not found');
  return module.exports;
}

export class TypeScriptService {
  /**
   * @param {object} opts
   * @param {() => string} opts.workdir
   * @param {(path: string) => Uint8Array|null} opts.readFile VFS read (null when missing)
   * @param {string|null} opts.proxyUrl
   * @param {string} [opts.amaroUrl]
   */
  constructor({ workdir, readFile, proxyUrl, amaroUrl }) {
    this._workdir = workdir;
    this._readFile = readFile;
    this._proxyUrl = proxyUrl;
    this._url = amaroUrl || DEFAULT_AMARO_URL;
    this._amaro = null;
    this._loading = null;
    this._cache = new Map(); // filename -> { mode, source, result }
    /** Mode for ES modules (a process run with --experimental-transform-types switches it). */
    this.esmMode = 'strip-only';
  }

  _load() {
    if (this._amaro) return Promise.resolve(this._amaro);
    if (!this._loading) {
      this._loading = this._fetchSource()
        .then((src) => (this._amaro = evaluateAmaro(src)))
        .finally(() => (this._loading = null));
    }
    return this._loading;
  }

  async _fetchSource() {
    for (const p of VFS_CANDIDATES(this._workdir())) {
      const b = this._readFile(p);
      if (b) return new TextDecoder().decode(b);
    }
    const urls = [this._url];
    if (this._proxyUrl) urls.push(`${this._proxyUrl}/proxy?url=${encodeURIComponent(this._url)}`);
    let last;
    for (const u of urls) {
      try {
        const r = await fetch(u);
        if (r.ok) return await r.text();
        last = new Error(`HTTP ${r.status}`);
      } catch (e) {
        last = e;
      }
    }
    throw new Error(
      `TypeScript support needs amaro@${AMARO_VERSION}, which could not be loaded from ${this._url} (${last?.message || last}). ` +
        'Install it in the project (npm i -D amaro) or pass `typescript: { amaroUrl }` to WebContainer.boot().',
    );
  }

  /**
   * Strip (or with mode 'transform', transform) TypeScript. Resolves `{ code, map? }` or rejects
   * with a plain `{ name, code, message }` error object in Node's format.
   */
  async strip(source, { filename = '', mode = 'strip-only', sourceMap = false } = {}) {
    const hit = filename && this._cache.get(filename);
    if (hit && hit.mode === mode && hit.sourceMap === sourceMap && hit.source === source) return hit.result;
    let amaro;
    try {
      amaro = await this._load();
    } catch (e) {
      throw { name: 'Error', code: 'ERR_OWC_TYPESCRIPT_UNAVAILABLE', message: e.message };
    }
    let out;
    try {
      out = amaro.transformSync(source, { mode, filename, sourceMap: mode === 'transform' && sourceMap });
    } catch (e) {
      throw toNodeError(e);
    }
    const result = { code: out.code, map: out.map };
    if (filename) this._cache.set(filename, { mode, sourceMap, source, result });
    return result;
  }
}
