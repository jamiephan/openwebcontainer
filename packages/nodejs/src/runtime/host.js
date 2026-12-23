// `owc:host`: what a language package's launcher (@openwebcontainer/python, …) needs beyond the
// Node.js API. Launchers are Node programs; this module gives them the package's assets, sockets
// that block, and synchronous outbound HTTP. It is not meant for application code.
import { hostSysRaw, sys, sysRaw, track, rt } from './rt.js';

/** Contents of an asset registered by a language package, e.g. `python/launcher.js`. */
export function loadAsset(name) {
  return hostSysRaw('loadAsset', { name }).bin;
}

/** Absolute URL of an asset, for `fetch()`. (A launcher's `import()` goes to the container's module loader.) */
export function assetUrl(name) {
  return hostSysRaw('assetUrl', { name }).value;
}

/** Run an asset as this process' CommonJS main script. */
export function runAsset(name) {
  const code = new TextDecoder().decode(loadAsset(name));
  const module = { exports: {} };
  const require = globalThis.__owc_Module.createRequire('/usr/local/lib/owc/launcher.js');
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', `${code}\n//# sourceURL=owc-asset:///${name}`);
  fn.call(module.exports, module.exports, require, module, `/usr/local/lib/owc/${name}`, '/usr/local/lib/owc');
  return module.exports;
}

const again = (e) => {
  if (e.code === 'EAGAIN') return true;
  throw e;
};
const timeoutOf = (t) => (t === undefined || t === null || t < 0 ? -1 : t);

/**
 * TCP sockets on the container's virtual network, for runtimes with a synchronous socket API.
 * Errors carry Node-style codes (EADDRINUSE, ECONNREFUSED, EPIPE, …). Timeouts are in ms;
 * leave them out to wait forever, 0 never waits.
 */
export const net = {
  /** Start listening; port 0 picks a free one. Returns the port. */
  listen: (port) => sys('blockListen', { port }),
  unlisten: (port) => sys('unlisten', { port }),
  /** Connect to a port of the container. Returns a socket id. */
  connect: (port) => sys('blockConnect', { port }),
  /** Next connection as `{ id, remotePort }`, or null on timeout. */
  accept(port, timeout) {
    for (let waited = false; ; waited = true) {
      try {
        return sys('blockAccept', { port });
      } catch (e) {
        again(e);
      }
      if (waited && timeoutOf(timeout) >= 0) return null;
      net.poll({ ports: [port], timeout });
    }
  },
  /** Up to `len` bytes: empty at end of stream, null on timeout. */
  recv(id, len = 65536, timeout, peek = false) {
    for (let waited = false; ; waited = true) {
      try {
        return sysRaw('blockRecv', { id, len, peek }).bin;
      } catch (e) {
        again(e);
      }
      if (waited && timeoutOf(timeout) >= 0) return null;
      net.poll({ socks: [id], timeout });
    }
  },
  send: (id, bytes) => sys('blockSend', { id }, bytes),
  /** Send end of stream; the socket can still receive. */
  shutdown: (id) => sys('blockShutdown', { id }),
  close: (id) => sys('blockClose', { id }),
  /** Wait until a port has a connection or a socket has bytes or EOF: `{ ports, socks }` that are ready. */
  poll: ({ ports = [], socks = [], timeout } = {}) => sys('blockPoll', { ports, socks, timeout: timeoutOf(timeout) }),
};

/**
 * Synchronous HTTP(S) request to the outside world: `{ status, statusText, url, headers, body }`.
 * GET and HEAD go to the server directly when it allows CORS; everything else, and servers that
 * don't, go through the configured proxy.
 */
export function fetchSync(url, { method = 'GET', headers = {}, body } = {}) {
  const r = hostSysRaw('fetch', { url: String(url), method, headers }, body);
  return { ...r.value, body: r.bin };
}

export default {
  loadAsset,
  assetUrl,
  runAsset,
  net,
  fetchSync,
  /** Keep the process alive until a promise settles. */
  track,
  /** Synchronous sleep, in ms. */
  sleep: (ms) => void sys('sleep', { ms }),
  get proxyUrl() {
    return rt.config?.proxyUrl ?? null;
  },
};
