// node:net — TCP over the kernel's virtual network. Connections to localhost go to other
// in-container servers; connections to external hosts go through the proxy's
// WebSocket→TCP relay (if configured).
import EventEmitter from './events.js';
import { Duplex } from './stream.js';
import { Buffer } from './buffer.js';
import { rt, sys, msg, on, ref, unref } from '../runtime/rt.js';
import process from '../runtime/process-core.js';

const sockets = new Map(); // kernel socket id -> Socket
const servers = new Map(); // port -> Server
const unixServers = new Map(); // socket path -> Server

on('conn', (m) => {
  const server = m.path !== undefined ? unixServers.get(m.path) : servers.get(m.port);
  if (!server) {
    msg('sockClose', { id: m.id });
    return;
  }
  const s = new Socket({ allowHalfOpen: server.allowHalfOpen });
  s._attachVirtual(m.id, m.port, m.remotePort);
  if (m.path !== undefined) s._unix(m.path);
  s.server = server;
  server._connections++;
  s.once('close', () => {
    server._connections--;
    server._maybeClosed();
  });
  server.emit('connection', s);
});
on('sockData', (m, bin) => sockets.get(m.id)?._onData(bin));
on('sockEnd', (m) => sockets.get(m.id)?._onEnd());
on('sockClose', (m) => sockets.get(m.id)?._onRemoteClose());

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::', '[::1]', '', 'openwebcontainer', undefined, null]);
export function isLocalHost(h) {
  return LOCAL_HOSTS.has(h) || (typeof h === 'string' && (h.endsWith('.localhost') || h === rt.init?.hostname));
}

/**
 * Requests to the host page's own service endpoints (`<page origin>/__owc/...`: npm mirror, CORS
 * proxy) always use the real network, even when the page itself is served from localhost.
 */
export function isHostService(protocol, host, port, path) {
  const origin = rt.config?.origin;
  if (!origin || !String(path || '/').startsWith('/__owc/')) return false;
  const o = new URL(origin);
  const def = (p) => (p === 'https:' ? 443 : 80);
  return o.protocol === protocol && o.hostname === String(host).replace(/^\[|\]$/g, '') && Number(o.port || def(o.protocol)) === Number(port || def(protocol));
}

export function isIPv4(s) {
  return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(s);
}
export function isIPv6(s) {
  return typeof s === 'string' && s.includes(':') && /^[0-9a-fA-F:.]+$/.test(s.replace(/^\[|\]$/g, '')) && s.split('::').length <= 2;
}
export function isIP(s) {
  return isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0;
}

function errWithCode(message, code, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

export class Socket extends Duplex {
  constructor(opts = {}) {
    super({ allowHalfOpen: !!opts.allowHalfOpen, emitClose: false, decodeStrings: true });
    this.connecting = false;
    this.pending = true;
    this._id = null;
    this._ws = null;
    this._ref = true;
    this._refHeld = false;
    this.bytesRead = 0;
    this._bytesWritten = 0;
    this.remoteAddress = undefined;
    this.remotePort = undefined;
    this.remoteFamily = undefined;
    this.localAddress = '127.0.0.1';
    this.localPort = undefined;
    this._timeoutMs = 0;
    this._timer = null;
    this._closed = false;
    this.encrypted = undefined;
    this.allowHalfOpen = !!opts.allowHalfOpen;
    this.on('end', () => {
      if (!this.allowHalfOpen) this.end();
    });
  }

  get bytesWritten() {
    return this._bytesWritten;
  }
  get readyState() {
    if (this.connecting) return 'opening';
    if (this.readable && this.writable) return 'open';
    if (this.readable && !this.writable) return 'readOnly';
    if (!this.readable && this.writable) return 'writeOnly';
    return 'closed';
  }

  _holdRef() {
    if (!this._refHeld && this._ref) {
      this._refHeld = true;
      ref();
    }
  }
  _releaseRef() {
    if (this._refHeld) {
      this._refHeld = false;
      unref();
    }
  }
  ref() {
    this._ref = true;
    if (!this._closed && (this._id != null || this._ws || this.connecting)) this._holdRef();
    return this;
  }
  unref() {
    this._ref = false;
    this._releaseRef();
    return this;
  }

  _attachVirtual(id, localPort, remotePort) {
    this._id = id;
    sockets.set(id, this);
    this.connecting = false;
    this.pending = false;
    this.remoteAddress = '127.0.0.1';
    this.remoteFamily = 'IPv4';
    this.remotePort = remotePort;
    this.localPort = localPort;
    this._holdRef();
  }

  _unix(path) {
    this._unixPath = path;
    this.remoteAddress = undefined;
    this.remoteFamily = undefined;
    this.remotePort = undefined;
    this.localPort = undefined;
  }

  connect(...args) {
    let opts;
    let cb;
    if (typeof args[args.length - 1] === 'function') cb = args.pop();
    if (typeof args[0] === 'object' && args[0] !== null) opts = args[0];
    else if (typeof args[0] === 'string' && isNaN(Number(args[0]))) opts = { path: args[0] };
    else opts = { port: Number(args[0]), host: args[1] };
    if (cb) this.once('connect', cb);
    const host = opts.host ?? 'localhost';
    const port = Number(opts.port);
    this.connecting = true;
    this._holdRef();
    if (opts.path) {
      // Unix domain socket: in-container IPC (tsx watch, language servers, ...).
      try {
        const id = sys('connectUnix', { path: String(opts.path) });
        this._attachVirtual(id, undefined, undefined);
        this._unix(String(opts.path));
        process.nextTick(() => {
          this.emit('connect');
          this.emit('ready');
          this._startTimer();
        });
      } catch (e) {
        const code = e.code || 'ENOENT';
        process.nextTick(() => this.destroy(errWithCode(`connect ${code} ${opts.path}`, code, { errno: code === 'ENOENT' ? -2 : -111, syscall: 'connect', address: opts.path })));
      }
      return this;
    }
    if (isLocalHost(host)) {
      try {
        const id = sys('connect', { port });
        this._attachVirtual(id, undefined, port);
        this.remotePort = port;
        this.localPort = 40000 + (id % 20000);
        process.nextTick(() => {
          this.emit('connect');
          this.emit('ready');
          this._startTimer();
        });
      } catch (e) {
        const err = errWithCode(`connect ECONNREFUSED 127.0.0.1:${port}`, 'ECONNREFUSED', { errno: -111, syscall: 'connect', address: '127.0.0.1', port });
        process.nextTick(() => this.destroy(err));
      }
      return this;
    }
    this._connectRelay(host, port, !!opts._tls);
    return this;
  }

  _connectRelay(host, port, tls) {
    const proxy = rt.config?.proxyUrl;
    if (!proxy || rt.config?.relay === false) {
      const e = errWithCode(`getaddrinfo ENOTFOUND ${host}`, 'ENOTFOUND', { errno: -3008, syscall: 'getaddrinfo', hostname: host });
      process.nextTick(() => this.destroy(e));
      return;
    }
    const url = new URL(proxy.replace(/\/$/, '') + '/relay', rt.config.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('host', host);
    url.searchParams.set('port', String(port));
    url.searchParams.set('tls', tls ? '1' : '0');
    let ws;
    try {
      ws = new WebSocket(url.toString());
    } catch (e) {
      process.nextTick(() => this.destroy(e));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    this.remoteAddress = host;
    this.remotePort = port;
    ws.onopen = () => {
      this.connecting = false;
      this.pending = false;
      this.emit('connect');
      if (tls) this.emit('secureConnect');
      this.emit('ready');
      this._startTimer();
    };
    ws.onmessage = (ev) => {
      const data = typeof ev.data === 'string' ? new TextEncoder().encode(ev.data) : new Uint8Array(ev.data);
      this._onData(data);
    };
    ws.onerror = () => {
      if (this.connecting) {
        this.destroy(errWithCode(`connect ECONNREFUSED ${host}:${port}`, 'ECONNREFUSED', { errno: -111, syscall: 'connect', address: host, port }));
      }
    };
    ws.onclose = () => {
      this._ws = null;
      this._onEnd();
      this._onRemoteClose();
    };
  }

  _onData(bin) {
    this.bytesRead += bin.length;
    this._touch();
    this.push(Buffer.from(bin));
  }
  _onEnd() {
    this.push(null);
  }
  _onRemoteClose() {
    if (!this.readableEnded) this.push(null);
    this.destroy();
  }

  _read() {}

  _write(chunk, enc, cb) {
    if (this.connecting) {
      this.once('connect', () => this._write(chunk, enc, cb));
      return;
    }
    this._bytesWritten += chunk.length;
    this._touch();
    if (this._id != null) {
      msg('sockWrite', { id: this._id }, chunk);
      cb();
    } else if (this._ws && this._ws.readyState === 1) {
      this._ws.send(chunk);
      cb();
    } else {
      cb(errWithCode('This socket has been ended by the other party', 'EPIPE', { errno: -32, syscall: 'write' }));
    }
  }

  _final(cb) {
    if (this.connecting) {
      this.once('connect', () => this._final(cb));
      return;
    }
    if (this._id != null) msg('sockEnd', { id: this._id });
    else if (this._ws) {
      try {
        this._ws.close(1000);
      } catch {}
    }
    cb();
  }

  _destroy(err, cb) {
    this._closed = true;
    this._clearTimer();
    if (this._id != null) {
      msg('sockClose', { id: this._id });
      sockets.delete(this._id);
      this._id = null;
    }
    if (this._ws) {
      try {
        this._ws.close();
      } catch {}
      this._ws = null;
    }
    this.connecting = false;
    this._releaseRef();
    cb(err);
    process.nextTick(() => this.emit('close', !!err));
  }

  destroySoon() {
    if (this.writable) this.end();
    if (this.writableFinished) this.destroy();
    else this.once('finish', () => this.destroy());
  }

  resetAndDestroy() {
    return this.destroy();
  }

  setTimeout(ms, cb) {
    this._timeoutMs = ms;
    if (cb) {
      if (ms === 0) this.off('timeout', cb);
      else this.once('timeout', cb);
    }
    this._startTimer();
    return this;
  }
  _startTimer() {
    this._clearTimer();
    if (this._timeoutMs > 0 && !this._closed) {
      this._timer = globalThis.__owc_nativeSetTimeout(() => this.emit('timeout'), this._timeoutMs);
    }
  }
  _clearTimer() {
    if (this._timer) globalThis.__owc_nativeClearTimeout(this._timer);
    this._timer = null;
  }
  _touch() {
    if (this._timeoutMs > 0) this._startTimer();
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  address() {
    return { address: this.localAddress, family: 'IPv4', port: this.localPort };
  }
  get timeout() {
    return this._timeoutMs || undefined;
  }
}

export class Server extends EventEmitter {
  constructor(opts, listener) {
    super();
    if (typeof opts === 'function') {
      listener = opts;
      opts = {};
    }
    opts = opts || {};
    this.allowHalfOpen = !!opts.allowHalfOpen;
    this.listening = false;
    this._port = null;
    this._connections = 0;
    this._ref = true;
    this._refHeld = false;
    this.maxConnections = undefined;
    this._closing = false;
    if (listener) this.on('connection', listener);
  }

  listen(...args) {
    let cb;
    if (typeof args[args.length - 1] === 'function') cb = args.pop();
    let port = 0;
    let host;
    const a0 = args[0];
    const unixPath = a0 && typeof a0 === 'object' ? a0.path : typeof a0 === 'string' && isNaN(Number(a0)) ? a0 : undefined;
    if (unixPath !== undefined) {
      if (cb) this.once('listening', cb);
      try {
        this._path = sys('listenUnix', { path: String(unixPath) });
      } catch (e) {
        const code = e.code || 'EADDRINUSE';
        process.nextTick(() => this.emit('error', errWithCode(`listen ${code}: ${code === 'EADDRINUSE' ? 'address already in use' : 'no such file or directory'} ${unixPath}`, code, { errno: code === 'EADDRINUSE' ? -98 : -2, syscall: 'listen', address: String(unixPath), port: -1 })));
        return this;
      }
      this.listening = true;
      unixServers.set(this._path, this);
      if (this._ref) {
        this._refHeld = true;
        ref();
      }
      process.nextTick(() => this.emit('listening'));
      return this;
    }
    if (a0 && typeof a0 === 'object') {
      port = Number(a0.port || 0);
      host = a0.host;
    } else if (a0 !== undefined && a0 !== null) {
      port = Number(a0);
      if (typeof args[1] === 'string') host = args[1];
    }
    if (cb) this.once('listening', cb);
    try {
      this._port = sys('listen', { port, host });
    } catch (e) {
      const err = errWithCode(`listen ${e.code}: address already in use ${host || '::'}:${port}`, e.code || 'EADDRINUSE', { errno: -98, syscall: 'listen', address: host || '::', port });
      process.nextTick(() => this.emit('error', err));
      return this;
    }
    this._host = host;
    this.listening = true;
    servers.set(this._port, this);
    if (this._ref) {
      this._refHeld = true;
      ref();
    }
    process.nextTick(() => this.emit('listening'));
    return this;
  }

  address() {
    if (!this.listening) return null;
    if (this._path !== undefined && this._path !== null) return this._path;
    const h = this._host;
    const v4 = h && isIPv4(h);
    return { address: v4 ? h : '::', family: v4 ? 'IPv4' : 'IPv6', port: this._port };
  }

  close(cb) {
    if (!this.listening) {
      if (cb) process.nextTick(cb, errWithCode('Server is not running.', 'ERR_SERVER_NOT_RUNNING'));
      return this;
    }
    if (cb) this.once('close', cb);
    if (this._path) {
      sys('unlistenUnix', { path: this._path });
      unixServers.delete(this._path);
      this._path = null;
    } else {
      sys('unlisten', { port: this._port });
      servers.delete(this._port);
    }
    this.listening = false;
    this._closing = true;
    if (this._refHeld) {
      this._refHeld = false;
      unref();
    }
    this._maybeClosed();
    return this;
  }

  _maybeClosed() {
    if (this._closing && this._connections <= 0) {
      this._closing = false;
      process.nextTick(() => this.emit('close'));
    }
  }

  getConnections(cb) {
    process.nextTick(cb, null, this._connections);
    return this;
  }
  ref() {
    this._ref = true;
    if (this.listening && !this._refHeld) {
      this._refHeld = true;
      ref();
    }
    return this;
  }
  unref() {
    this._ref = false;
    if (this._refHeld) {
      this._refHeld = false;
      unref();
    }
    return this;
  }
  [Symbol.asyncDispose]() {
    return new Promise((r) => this.close(() => r()));
  }
}

export function createServer(opts, listener) {
  return new Server(opts, listener);
}

export function connect(...args) {
  const s = new Socket(typeof args[0] === 'object' ? args[0] : {});
  if (typeof args[0] === 'object' && args[0].timeout) s.setTimeout(args[0].timeout);
  return s.connect(...args);
}
export const createConnection = connect;

export class BlockList {
  constructor() {
    this.rules = [];
  }
  addAddress(a) {
    this.rules.push(a);
  }
  addRange() {}
  addSubnet() {}
  check(a) {
    return this.rules.includes(a);
  }
}
export class SocketAddress {
  constructor(o = {}) {
    this.address = o.address || '127.0.0.1';
    this.port = o.port || 0;
    this.family = o.family || 'ipv4';
    this.flowlabel = 0;
  }
}

export function getDefaultAutoSelectFamily() {
  return true;
}
export function setDefaultAutoSelectFamily() {}
export function getDefaultAutoSelectFamilyAttemptTimeout() {
  return 250;
}
export function setDefaultAutoSelectFamilyAttemptTimeout() {}

const net = {
  Socket, Server, Stream: Socket, createServer, connect, createConnection, isIP, isIPv4, isIPv6, BlockList, SocketAddress,
  getDefaultAutoSelectFamily, setDefaultAutoSelectFamily, getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout,
};
export default net;
