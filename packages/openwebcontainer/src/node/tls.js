// node:tls — client TLS connections are terminated by the proxy relay (Cloudflare's
// `connect()` with secureTransport), so the socket the program sees is already decrypted.
import net from './net.js';
import { Duplex } from './stream.js';

/**
 * Node's internal adapter that lets a TLSSocket run over any duplex stream instead of a real
 * socket. Some libraries take its class from `new TLSSocket(stream)._handle._parentWrap` (got's
 * http2-wrapper, loaded by Docusaurus); here it simply relays bytes to and from the stream.
 */
class JSStreamSocket extends Duplex {
  constructor(stream) {
    super();
    this.stream = stream;
    stream.on('data', (chunk) => {
      if (!this.push(chunk)) stream.pause?.();
    });
    stream.on('end', () => this.push(null));
    stream.on('error', (err) => this.destroy(err));
  }
  _read() {
    this.stream.resume?.();
  }
  _write(chunk, encoding, cb) {
    this.stream.write(chunk, encoding, cb);
  }
  _final(cb) {
    this.stream.end();
    cb();
  }
  _destroy(err, cb) {
    this.stream.destroy?.();
    cb(err);
  }
}

export class TLSSocket extends net.Socket {
  constructor(socket, opts = {}) {
    super(opts);
    // Over a plain stream (not a socket) Node's handle is a JSStreamSocket wrapper.
    if (socket && !(socket instanceof net.Socket) && typeof socket.on === 'function') this._handle = { _parentWrap: new JSStreamSocket(socket) };
    this.encrypted = true;
    this.authorized = true;
    this.authorizationError = null;
    this.alpnProtocol = false;
  }
  getPeerCertificate() {
    return {};
  }
  getCipher() {
    return { name: 'TLS_AES_128_GCM_SHA256', standardName: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' };
  }
  getProtocol() {
    return 'TLSv1.3';
  }
  getSession() {
    return undefined;
  }
  setServername() {}
}

export function connect(...args) {
  let opts = {};
  let cb;
  if (typeof args[args.length - 1] === 'function') cb = args.pop();
  if (typeof args[0] === 'object') opts = args[0];
  else opts = { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined, ...(typeof args[1] === 'object' ? args[1] : args[2] || {}) };
  const s = new TLSSocket(null, opts);
  if (cb) s.once('secureConnect', cb);
  s.connect({ ...opts, host: opts.host || opts.servername || 'localhost', _tls: true });
  // Local (virtual) connections have no TLS layer; emit secureConnect for compatibility.
  s.once('connect', () => {
    if (net.Socket.prototype.connect && !s._ws) s.emit('secureConnect');
  });
  return s;
}

export class Server extends net.Server {}
export function createServer(opts, listener) {
  return new Server(opts, listener);
}
export function createSecureContext(opts) {
  return { context: {}, options: opts };
}
export const checkServerIdentity = () => undefined;
export const DEFAULT_ECDH_CURVE = 'auto';
export const DEFAULT_MIN_VERSION = 'TLSv1.2';
export const DEFAULT_MAX_VERSION = 'TLSv1.3';
export const rootCertificates = [];
export function getCiphers() {
  return ['tls_aes_128_gcm_sha256', 'tls_aes_256_gcm_sha384', 'tls_chacha20_poly1305_sha256'];
}

export const DEFAULT_CIPHERS = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';
export const CLIENT_RENEG_LIMIT = 3;
export const CLIENT_RENEG_WINDOW = 600;
// TLS terminates in the browser (fetch) or the owc-proxy relay, so there is no CA store here.
let defaultCA = null;
export function getCACertificates(type = 'default') {
  if (!['default', 'system', 'bundled', 'extra'].includes(type)) {
    throw Object.assign(new TypeError("The argument 'type' must be one of: 'default', 'system', 'bundled', 'extra'. Received '" + type + "'"), { code: 'ERR_INVALID_ARG_VALUE' });
  }
  return type === 'default' && defaultCA ? defaultCA.slice() : rootCertificates.slice();
}
export function setDefaultCACertificates(certs) {
  if (!Array.isArray(certs)) throw Object.assign(new TypeError('The "certs" argument must be an instance of Array.'), { code: 'ERR_INVALID_ARG_TYPE' });
  defaultCA = certs.map(String);
}
export function getCertificateCompressionAlgorithms() {
  return [];
}

const tls = {
  TLSSocket, connect, Server, createServer, createSecureContext, checkServerIdentity, DEFAULT_ECDH_CURVE, DEFAULT_MIN_VERSION, DEFAULT_MAX_VERSION, rootCertificates, getCiphers,
  DEFAULT_CIPHERS, CLIENT_RENEG_LIMIT, CLIENT_RENEG_WINDOW, getCACertificates, setDefaultCACertificates, getCertificateCompressionAlgorithms,
};
export default tls;
