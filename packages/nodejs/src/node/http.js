// node:http — HTTP/1.1 over the virtual TCP network (servers, and clients talking to
// in-container servers). Requests to external hosts are performed with fetch() through
// the CORS proxy, since browsers cannot open raw TCP/TLS connections.
import EventEmitter from './events.js';
import StreamModule, { Readable } from './stream.js';
import { Buffer } from './buffer.js';
import net, { isLocalHost, isHostService } from './net.js';
import { rt, ref, unref } from '../runtime/rt.js';
import process from '../runtime/process-core.js';

const LegacyStream = StreamModule.Stream;
const CRLF = '\r\n';

export const METHODS = [
  'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD', 'LINK', 'LOCK', 'M-SEARCH', 'MERGE',
  'MKACTIVITY', 'MKCALENDAR', 'MKCOL', 'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
  'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE', 'TRACE', 'UNBIND', 'UNLINK',
  'UNLOCK', 'UNSUBSCRIBE',
];

export const STATUS_CODES = {
  100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints', 200: 'OK', 201: 'Created',
  202: 'Accepted', 203: 'Non-Authoritative Information', 204: 'No Content', 205: 'Reset Content', 206: 'Partial Content',
  207: 'Multi-Status', 208: 'Already Reported', 226: 'IM Used', 300: 'Multiple Choices', 301: 'Moved Permanently',
  302: 'Found', 303: 'See Other', 304: 'Not Modified', 305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 406: 'Not Acceptable', 407: 'Proxy Authentication Required', 408: 'Request Timeout',
  409: 'Conflict', 410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Payload Too Large',
  414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable', 417: 'Expectation Failed',
  418: "I'm a Teapot", 421: 'Misdirected Request', 422: 'Unprocessable Entity', 423: 'Locked', 424: 'Failed Dependency',
  425: 'Too Early', 426: 'Upgrade Required', 428: 'Precondition Required', 429: 'Too Many Requests',
  431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons', 500: 'Internal Server Error',
  501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported', 506: 'Variant Also Negotiates', 507: 'Insufficient Storage', 508: 'Loop Detected',
  509: 'Bandwidth Limit Exceeded', 510: 'Not Extended', 511: 'Network Authentication Required',
};

export const maxHeaderSize = 16384;

function codeErr(Ctor, code, message) {
  const e = new Ctor(message);
  e.code = code;
  return e;
}

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
export function validateHeaderName(name) {
  if (typeof name !== 'string' || !name || !TOKEN.test(name)) {
    throw codeErr(TypeError, 'ERR_INVALID_HTTP_TOKEN', `Header name must be a valid HTTP token ["${name}"]`);
  }
}
export function validateHeaderValue(name, value) {
  if (value === undefined) throw codeErr(TypeError, 'ERR_HTTP_INVALID_HEADER_VALUE', `Invalid value "${value}" for header "${name}"`);
  if (/[^\t\x20-\x7e\x80-\xff]/.test(String(value))) throw codeErr(TypeError, 'ERR_INVALID_CHAR', `Invalid character in header content ["${name}"]`);
}

// ---------------------------------------------------------------------------
// Incremental HTTP/1.x parser
// ---------------------------------------------------------------------------

const SINGLE_VALUE = new Set([
  'age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host', 'if-modified-since',
  'if-unmodified-since', 'last-modified', 'location', 'max-forwards', 'proxy-authorization', 'referer',
  'retry-after', 'server', 'user-agent',
]);

export function addHeader(headers, name, value) {
  const k = name.toLowerCase();
  if (k === 'set-cookie') {
    (headers[k] ||= []).push(value);
  } else if (k in headers) {
    if (!SINGLE_VALUE.has(k)) headers[k] += (k === 'cookie' ? '; ' : ', ') + value;
  } else {
    headers[k] = value;
  }
}

export class HTTPParser {
  constructor(kind, h) {
    this.kind = kind; // 'request' | 'response'
    this.h = h; // { onHead(info) -> 'skipBody'|undefined, onBody(buf), onDone(), onError(err), onUpgrade(rest) }
    this.buf = Buffer.alloc(0);
    this.state = 'head';
    this.remaining = 0;
    this.paused = false;
  }
  execute(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    this._run();
  }
  _run() {
    while (!this.paused) {
      if (this.state === 'head') {
        const idx = this.buf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (this.buf.length > 81920) return this._fail('HPE_HEADER_OVERFLOW', 'Header overflow');
          return;
        }
        let headText = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 4);
        headText = headText.replace(/^(\r\n)+/, '');
        if (!headText) continue;
        const lines = headText.split('\r\n');
        const first = lines.shift();
        const info = { headers: {}, rawHeaders: [] }; // plain objects, like Node (libraries call headers.hasOwnProperty)
        if (this.kind === 'request') {
          const m = /^([A-Z-]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(first);
          if (!m) return this._fail('HPE_INVALID_METHOD', 'Parse Error: Invalid method encountered');
          info.method = m[1];
          info.url = m[2];
          info.versionMajor = +m[3];
          info.versionMinor = +m[4];
        } else {
          const m = /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(first);
          if (!m) return this._fail('HPE_INVALID_CONSTANT', 'Parse Error: Expected HTTP/');
          info.versionMajor = +m[1];
          info.versionMinor = +m[2];
          info.statusCode = +m[3];
          info.statusMessage = m[4] || '';
        }
        for (const line of lines) {
          const c = line.indexOf(':');
          if (c <= 0) continue;
          const name = line.slice(0, c).trim();
          const value = line.slice(c + 1).trim();
          info.rawHeaders.push(name, value);
          addHeader(info.headers, name, value);
        }
        const hdr = info.headers;
        const conn = (hdr.connection || '').toLowerCase();
        info.shouldKeepAlive = info.versionMajor === 1 && info.versionMinor >= 1 ? !conn.includes('close') : conn.includes('keep-alive');
        info.upgrade = this.kind === 'request' ? (!!hdr.upgrade && conn.includes('upgrade')) || info.method === 'CONNECT' : info.statusCode === 101;
        const te = (hdr['transfer-encoding'] || '').toLowerCase();
        const cl = hdr['content-length'];
        const skip = this.h.onHead(info);
        if (info.upgrade) {
          this.paused = true;
          const rest = this.buf;
          this.buf = Buffer.alloc(0);
          this.h.onUpgrade?.(rest, info);
          return;
        }
        if (skip === 'skipBody' || (this.kind === 'response' && (info.statusCode < 200 || info.statusCode === 204 || info.statusCode === 304))) {
          if (this.kind === 'response' && info.statusCode >= 100 && info.statusCode < 200) continue;
          this.state = 'head';
          this.h.onDone();
          continue;
        }
        if (te.includes('chunked')) {
          this.state = 'chunk-size';
        } else if (cl !== undefined) {
          this.remaining = parseInt(cl, 10) || 0;
          this.state = 'length';
          if (this.remaining === 0) {
            this.state = 'head';
            this.h.onDone();
          }
        } else if (this.kind === 'response') {
          this.state = 'eof';
        } else {
          this.state = 'head';
          this.h.onDone();
        }
        continue;
      }
      if (this.state === 'length') {
        if (!this.buf.length) return;
        const n = Math.min(this.remaining, this.buf.length);
        const part = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        this.remaining -= n;
        this.h.onBody(Buffer.from(part));
        if (this.remaining === 0) {
          this.state = 'head';
          this.h.onDone();
        }
        continue;
      }
      if (this.state === 'chunk-size') {
        const idx = this.buf.indexOf('\r\n');
        if (idx < 0) return;
        const line = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 2);
        const size = parseInt(line.split(';')[0].trim(), 16);
        if (Number.isNaN(size)) return this._fail('HPE_INVALID_CHUNK_SIZE', 'Parse Error: Invalid character in chunk size');
        if (size === 0) this.state = 'trailers';
        else {
          this.remaining = size;
          this.state = 'chunk-data';
        }
        continue;
      }
      if (this.state === 'chunk-data') {
        if (!this.buf.length) return;
        const n = Math.min(this.remaining, this.buf.length);
        this.h.onBody(Buffer.from(this.buf.subarray(0, n)));
        this.buf = this.buf.subarray(n);
        this.remaining -= n;
        if (this.remaining === 0) this.state = 'chunk-end';
        continue;
      }
      if (this.state === 'chunk-end') {
        if (this.buf.length < 2) return;
        this.buf = this.buf.subarray(2);
        this.state = 'chunk-size';
        continue;
      }
      if (this.state === 'trailers') {
        const idx = this.buf.indexOf('\r\n');
        if (idx < 0) return;
        const line = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 2);
        if (line === '') {
          this.state = 'head';
          this.h.onDone();
        }
        continue;
      }
      if (this.state === 'eof') {
        if (this.buf.length) {
          this.h.onBody(Buffer.from(this.buf));
          this.buf = Buffer.alloc(0);
        }
        return;
      }
      return;
    }
  }
  finish() {
    if (this.state === 'eof') {
      this.state = 'head';
      this.h.onDone();
    } else if (this.state !== 'head') {
      this.h.onError?.(codeErr(Error, 'ECONNRESET', 'aborted'));
    }
  }
  _fail(code, message) {
    this.paused = true;
    const e = codeErr(Error, code, message);
    e.bytesParsed = 0;
    this.h.onError?.(e);
  }
}

// ---------------------------------------------------------------------------
// IncomingMessage
// ---------------------------------------------------------------------------

export class IncomingMessage extends Readable {
  constructor(socket) {
    super();
    this.socket = socket;
    this.httpVersionMajor = 1;
    this.httpVersionMinor = 1;
    this.httpVersion = '1.1';
    this.complete = false;
    this.rawHeaders = [];
    this.rawTrailers = [];
    this.headers = {};
    this.trailers = {};
    this.joinDuplicateHeaders = false;
    this.aborted = false;
    this.upgrade = false;
    this.url = '';
    this.method = null;
    this.statusCode = null;
    this.statusMessage = null;
    this._dumped = false;
  }
  get connection() {
    return this.socket;
  }
  get headersDistinct() {
    const out = {};
    for (let i = 0; i < this.rawHeaders.length; i += 2) (out[this.rawHeaders[i].toLowerCase()] ||= []).push(this.rawHeaders[i + 1]);
    return out;
  }
  get trailersDistinct() {
    return {};
  }
  setTimeout(ms, cb) {
    if (cb) this.on('timeout', cb);
    this.socket?.setTimeout?.(ms, () => this.emit('timeout'));
    return this;
  }
  _read() {}
  _dump() {
    if (!this._dumped) {
      this._dumped = true;
      this.resume();
    }
  }
  _destroy(err, cb) {
    if (!this.readableEnded || !this.complete) {
      this.aborted = !this.complete;
    }
    cb(err);
  }
}

// ---------------------------------------------------------------------------
// OutgoingMessage / ServerResponse
// ---------------------------------------------------------------------------

export class OutgoingMessage extends LegacyStream {
  constructor() {
    super();
    this._hdrs = Object.create(null);
    this._header = null;
    this.chunkedEncoding = false;
    this.useChunkedEncodingByDefault = true;
    this.sendDate = false;
    this._hasBody = true;
    this.finished = false;
    this.writableEnded = false;
    this.writableFinished = false;
    this.writable = true;
    this.destroyed = false;
    this.socket = null;
    this.shouldKeepAlive = true;
    this.strictContentLength = false;
    this._pending = [];
    this._closed = false;
    this.maxRequestsOnConnectionReached = false;
  }
  get connection() {
    return this.socket;
  }
  get headersSent() {
    return !!this._header;
  }
  get writableLength() {
    return 0;
  }
  get writableHighWaterMark() {
    return 16384;
  }
  get writableObjectMode() {
    return false;
  }
  get writableCorked() {
    return 0;
  }
  get writableNeedDrain() {
    return false;
  }
  setHeader(name, value) {
    if (this._header) throw codeErr(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot set headers after they are sent to the client');
    validateHeaderName(name);
    validateHeaderValue(name, value);
    this._hdrs[String(name).toLowerCase()] = [name, value];
    return this;
  }
  setHeaders(headers) {
    for (const [k, v] of headers instanceof Map || (globalThis.Headers && headers instanceof Headers) ? headers.entries() : Object.entries(headers)) this.setHeader(k, v);
    return this;
  }
  appendHeader(name, value) {
    const k = name.toLowerCase();
    const cur = this._hdrs[k];
    if (!cur) return this.setHeader(name, value);
    const list = Array.isArray(cur[1]) ? cur[1] : [cur[1]];
    this._hdrs[k] = [cur[0], list.concat(value)];
    return this;
  }
  getHeader(name) {
    return this._hdrs[String(name).toLowerCase()]?.[1];
  }
  getHeaders() {
    const o = Object.create(null);
    for (const k in this._hdrs) o[k] = this._hdrs[k][1];
    return o;
  }
  getHeaderNames() {
    return Object.keys(this._hdrs);
  }
  getRawHeaderNames() {
    return Object.values(this._hdrs).map((v) => v[0]);
  }
  hasHeader(name) {
    return String(name).toLowerCase() in this._hdrs;
  }
  removeHeader(name) {
    if (this._header) throw codeErr(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot remove headers after they are sent to the client');
    delete this._hdrs[String(name).toLowerCase()];
  }
  flushHeaders() {
    if (!this._header) this._implicitHeader();
    this._flushHead();
  }
  /**
   * Node's (internal, but monkey-patched in the wild) `_renderHeaders()`: the headers to be sent,
   * as an object. `union` (used by http-server) wraps it and calls the original without
   * arguments, so our own head serialisation must not live under this name.
   */
  _renderHeaders() {
    if (this._header) throw codeErr(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot render headers after they are sent to the client');
    const o = {};
    for (const k in this._hdrs) o[k] = this._hdrs[k][1];
    return o;
  }
  _serializeHead(firstLine, extra) {
    let s = firstLine + CRLF;
    const all = { ...this._hdrs, ...extra };
    for (const k in all) {
      const [name, value] = all[k];
      if (Array.isArray(value)) for (const v of value) s += `${name}: ${v}${CRLF}`;
      else s += `${name}: ${value}${CRLF}`;
    }
    return s + CRLF;
  }
  _finalizeHeaders(firstLine) {
    const has = (k) => k in this._hdrs;
    const extra = {};
    if (this.sendDate && !has('date')) extra.date = ['Date', new Date().toUTCString()];
    if (!has('connection')) extra.connection = ['Connection', this.shouldKeepAlive ? 'keep-alive' : 'close'];
    if (this.shouldKeepAlive && !has('keep-alive') && this._isServer) extra['keep-alive'] = ['Keep-Alive', 'timeout=5'];
    const te = this._hdrs['transfer-encoding'];
    if (te) {
      this.chunkedEncoding = /chunked/i.test(String(te[1]));
    } else if (!has('content-length') && this._hasBody && this.useChunkedEncodingByDefault) {
      if (this._contentLength != null) {
        extra['content-length'] = ['Content-Length', String(this._contentLength)];
      } else if (this._httpMinor !== 0) {
        extra['transfer-encoding'] = ['Transfer-Encoding', 'chunked'];
        this.chunkedEncoding = true;
      } else {
        this.shouldKeepAlive = false;
        extra.connection = ['Connection', 'close'];
      }
    }
    this._header = this._serializeHead(firstLine, extra);
  }
  _flushHead() {
    if (this._header && !this._headSent) {
      this._headSent = true;
      this._sendRaw(Buffer.from(this._header, 'latin1'));
    }
  }
  _sendRaw(buf) {
    if (this.socket && !this.socket.destroyed) this.socket.write(buf);
    else this._pending.push(buf);
  }
  _flushPending() {
    const p = this._pending;
    this._pending = [];
    for (const b of p) this.socket.write(b);
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (this.writableEnded) {
      const e = codeErr(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
      process.nextTick(() => {
        cb?.(e);
        this.emit('error', e);
      });
      return false;
    }
    if (chunk === null) throw codeErr(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
    if (!this._header) this._implicitHeader();
    this._flushHead();
    if (chunk !== undefined && chunk !== '' && this._hasBody) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk.buffer ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : chunk);
      if (buf.length) {
        if (this.chunkedEncoding) this._sendRaw(Buffer.concat([Buffer.from(buf.length.toString(16) + CRLF), buf, Buffer.from(CRLF)]));
        else this._sendRaw(buf);
      }
    }
    if (cb) process.nextTick(cb);
    return true;
  }
  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (this.writableEnded) {
      if (cb) process.nextTick(cb);
      return this;
    }
    if (!this._header) {
      if (chunk !== undefined && chunk !== null && this._hasBody) {
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding || 'utf8') : chunk.byteLength ?? chunk.length;
        this._contentLength = len;
      } else {
        this._contentLength = 0;
      }
      this._implicitHeader();
    }
    if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
    else this._flushHead();
    if (this.chunkedEncoding && this._hasBody) this._sendRaw(Buffer.from('0\r\n\r\n'));
    this.finished = true;
    this.writableEnded = true;
    this.writable = false;
    if (cb) this.once('finish', cb);
    const finish = () => {
      this.writableFinished = true;
      this.emit('prefinish');
      this.emit('finish');
      this._onFinish?.();
    };
    if (this.socket) process.nextTick(finish);
    else this.once('socket', () => process.nextTick(finish));
    return this;
  }
  cork() {}
  uncork() {}
  setTimeout(ms, cb) {
    if (cb) this.on('timeout', cb);
    this.socket?.setTimeout?.(ms, () => this.emit('timeout'));
    return this;
  }
  destroy(err) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.socket) this.socket.destroy(err);
    else if (err) process.nextTick(() => this.emit('error', err));
    return this;
  }
  addTrailers() {}
}

export class ServerResponse extends OutgoingMessage {
  constructor(req, opts) {
    super();
    this.req = req;
    this._isServer = true;
    this.statusCode = 200;
    this.statusMessage = undefined;
    this.sendDate = true;
    this._httpMinor = req?.httpVersionMinor ?? 1;
    if (req?.method === 'HEAD') this._hasBody = false;
    this.shouldKeepAlive = req ? req._keepAlive !== false : true;
    this._sent100 = false;
    this._expect_continue = false;
  }
  assignSocket(socket) {
    this.socket = socket;
    this.emit('socket', socket);
    this._flushPending();
  }
  detachSocket() {
    this.socket = null;
  }
  writeContinue(cb) {
    this.socket?.write('HTTP/1.1 100 Continue\r\n\r\n');
    this._sent100 = true;
    if (cb) process.nextTick(cb);
  }
  writeProcessing(cb) {
    this.socket?.write('HTTP/1.1 102 Processing\r\n\r\n');
    if (cb) process.nextTick(cb);
  }
  writeEarlyHints(hints, cb) {
    let s = 'HTTP/1.1 103 Early Hints\r\n';
    for (const [k, v] of Object.entries(hints)) for (const vv of [].concat(v)) s += `${k}: ${vv}\r\n`;
    this.socket?.write(s + '\r\n');
    if (cb) process.nextTick(cb);
  }
  _implicitHeader() {
    this.writeHead(this.statusCode);
  }
  writeHead(statusCode, reason, headers) {
    if (this._header) throw codeErr(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot write headers after they are sent to the client');
    if (typeof reason !== 'string') {
      headers = reason;
      reason = undefined;
    }
    statusCode |= 0;
    if (statusCode < 100 || statusCode > 999) throw codeErr(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', `Invalid status code: ${statusCode}`);
    this.statusCode = statusCode;
    this.statusMessage = reason || this.statusMessage || STATUS_CODES[statusCode] || 'unknown';
    if (headers) {
      if (Array.isArray(headers)) {
        if (headers.length && Array.isArray(headers[0])) for (const [k, v] of headers) this.appendHeader(k, v);
        else for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i], headers[i + 1]);
      } else {
        for (const k of Object.keys(headers)) if (headers[k] !== undefined) this.setHeader(k, headers[k]);
      }
    }
    if (statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)) this._hasBody = false;
    this._finalizeHeaders(`HTTP/1.${this._httpMinor === 0 ? 0 : 1} ${statusCode} ${this.statusMessage}`);
    return this;
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class Server extends net.Server {
  constructor(opts, requestListener) {
    if (typeof opts === 'function') {
      requestListener = opts;
      opts = {};
    }
    super({ allowHalfOpen: true });
    opts = opts || {};
    this.timeout = 0;
    this.keepAliveTimeout = 5000;
    this.headersTimeout = 60000;
    this.requestTimeout = 300000;
    this.maxHeadersCount = null;
    this.maxRequestsPerSocket = 0;
    this._IncomingMessage = opts.IncomingMessage || IncomingMessage;
    this._ServerResponse = opts.ServerResponse || ServerResponse;
    this._conns = new Set();
    if (requestListener) this.on('request', requestListener);
    this.on('connection', (socket) => this._handleConnection(socket));
  }
  setTimeout(ms, cb) {
    this.timeout = ms;
    if (cb) this.on('timeout', cb);
    return this;
  }
  closeAllConnections() {
    for (const s of this._conns) s.destroy();
  }
  closeIdleConnections() {
    for (const s of this._conns) if (!s._owcBusy) s.destroy();
  }
  _handleConnection(socket) {
    this._conns.add(socket);
    socket.once('close', () => this._conns.delete(socket));
    const server = this;
    const queue = [];
    let current = null;
    let req = null;
    const next = () => {
      if (current || !queue.length) return;
      const [rq, rs] = queue.shift();
      current = rs;
      socket._owcBusy = true;
      rs._onFinish = () => {
        current = null;
        socket._owcBusy = false;
        rq._onResponseDone?.();
        if (!rs.shouldKeepAlive) {
          socket.end();
        } else {
          next();
        }
      };
      rs.assignSocket(socket);
      const expect = (rq.headers.expect || '').toLowerCase();
      if (expect === '100-continue') {
        if (server.listenerCount('checkContinue') > 0) server.emit('checkContinue', rq, rs);
        else {
          rs.writeContinue();
          server.emit('request', rq, rs);
        }
      } else {
        server.emit('request', rq, rs);
      }
    };
    const parser = new HTTPParser('request', {
      onHead(info) {
        req = new server._IncomingMessage(socket);
        req.method = info.method;
        req.url = info.url;
        req.httpVersionMajor = info.versionMajor;
        req.httpVersionMinor = info.versionMinor;
        req.httpVersion = `${info.versionMajor}.${info.versionMinor}`;
        req.headers = info.headers;
        req.rawHeaders = info.rawHeaders;
        req.upgrade = info.upgrade;
        req._keepAlive = info.shouldKeepAlive;
        if (info.upgrade) return;
        const res = new server._ServerResponse(req);
        res.shouldKeepAlive = info.shouldKeepAlive;
        queue.push([req, res]);
        next();
      },
      onBody(chunk) {
        req?.push(chunk);
      },
      onDone() {
        if (req) {
          req.complete = true;
          req.push(null);
        }
      },
      onUpgrade(rest) {
        socket.removeListener('data', onData);
        if (server.listenerCount('upgrade') > 0) {
          server.emit('upgrade', req, socket, rest);
        } else {
          socket.destroy();
        }
      },
      onError(err) {
        if (server.listenerCount('clientError') > 0) server.emit('clientError', err, socket);
        else {
          try {
            socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          } catch {}
          socket.destroy();
        }
      },
    });
    const onData = (chunk) => parser.execute(chunk);
    socket.on('data', onData);
    socket.on('end', () => {
      parser.finish();
      if (!current && !queue.length) socket.end();
    });
    socket.on('close', () => {
      for (const [rq, rs] of [current ? [req, current] : null, ...queue].filter(Boolean)) {
        if (!rq.complete) {
          rq.aborted = true;
          rq.emit('aborted');
        }
        if (!rs.writableFinished) {
          rs.emit('close');
        }
        rq.emit('close');
      }
    });
    socket.on('error', (e) => {
      if (server.listenerCount('clientError') > 0) server.emit('clientError', e, socket);
    });
  }
}

const origEnd = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (...args) {
  const r = origEnd.apply(this, args);
  this.once('finish', () => process.nextTick(() => this.emit('close')));
  return r;
};

export function createServer(opts, listener) {
  return new Server(opts, listener);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class Agent extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.options = { path: null, ...opts };
    this.keepAlive = !!opts.keepAlive;
    this.keepAliveMsecs = opts.keepAliveMsecs || 1000;
    this.maxSockets = opts.maxSockets || Infinity;
    this.maxFreeSockets = opts.maxFreeSockets || 256;
    this.maxTotalSockets = opts.maxTotalSockets || Infinity;
    this.totalSocketCount = 0;
    this.defaultPort = 80;
    this.protocol = 'http:';
    this.requests = Object.create(null);
    this.sockets = Object.create(null);
    this.freeSockets = Object.create(null);
  }
  createConnection(opts, cb) {
    const s = net.connect(opts);
    if (cb) s.once('connect', () => cb(null, s));
    return s;
  }
  getName(o = {}) {
    return `${o.host || 'localhost'}:${o.port || ''}:${o.localAddress || ''}`;
  }
  addRequest() {}
  keepSocketAlive() {
    return true;
  }
  reuseSocket() {}
  destroy() {}
}
export const globalAgent = new Agent();

function parseRequestArgs(input, options, cb, defaultProtocol) {
  if (typeof input === 'string' || input instanceof URL) {
    const u = new URL(String(input));
    const fromUrl = {
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port,
      path: u.pathname + u.search,
      auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : undefined,
    };
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    options = { ...fromUrl, ...(options || {}) };
  } else {
    cb = options;
    options = { ...(input || {}) };
  }
  options.protocol ||= defaultProtocol;
  return [options, cb];
}

export class ClientRequest extends OutgoingMessage {
  constructor(input, options, cb, defaults = {}) {
    super();
    const [opts, callback] = parseRequestArgs(input, options, cb, defaults.protocol || 'http:');
    if (callback) this.once('response', callback);
    this.method = (opts.method || 'GET').toUpperCase();
    this.protocol = opts.protocol;
    this.host = opts.hostname || (opts.host ? String(opts.host).replace(/:\d+$/, '') : 'localhost');
    this.host = this.host.replace(/^\[|\]$/g, '');
    const defPort = this.protocol === 'https:' ? 443 : 80;
    this.port = Number(opts.port || (opts.host && /:(\d+)$/.exec(opts.host)?.[1]) || defaults.defaultPort || defPort);
    this.path = opts.path || '/';
    this.agent = opts.agent;
    this.aborted = false;
    this.reusedSocket = false;
    this.maxHeadersCount = null;
    this._httpMinor = 1;
    this._isServer = false;
    this.timeoutCb = null;
    this.sendDate = false;
    this.shouldKeepAlive = false;
    this._body = [];
    this.useChunkedEncodingByDefault = !['GET', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT'].includes(this.method);
    if (opts.headers) {
      if (Array.isArray(opts.headers)) for (let i = 0; i < opts.headers.length; i += 2) this.appendHeader(opts.headers[i], opts.headers[i + 1]);
      else for (const k of Object.keys(opts.headers)) if (opts.headers[k] !== undefined) this.setHeader(k, opts.headers[k]);
    }
    if (opts.setHost !== false && !this.hasHeader('host')) {
      this.setHeader('Host', this.port === defPort ? this.host : `${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}`);
    }
    if (opts.auth && !this.hasHeader('authorization')) this.setHeader('Authorization', 'Basic ' + Buffer.from(opts.auth).toString('base64'));
    if (opts.timeout) this.setTimeout(opts.timeout);
    if (opts.signal) {
      if (opts.signal.aborted) process.nextTick(() => this.destroy(abortErr()));
      else opts.signal.addEventListener('abort', () => this.destroy(abortErr()), { once: true });
    }
    this._socketPath = opts.socketPath; // Unix domain socket target (e.g. Docker-style APIs, tsx IPC)
    this._local = !!this._socketPath || (isLocalHost(this.host) && !isHostService(this.protocol, this.host, this.port, this.path));
    this._createConnection = opts.createConnection;
    ref();
    this._refd = true;
    if (this._local || opts.createConnection) process.nextTick(() => this._connectVirtual());
  }
  _release() {
    if (this._refd) {
      this._refd = false;
      unref();
    }
  }
  _implicitHeader() {
    this._finalizeHeaders(`${this.method} ${this.path} HTTP/1.1`);
  }
  _connectVirtual() {
    if (this.destroyed) return;
    const target = this._socketPath ? { path: this._socketPath } : { host: this.host, port: this.port };
    const socket = this._createConnection ? this._createConnection(target) : net.connect(target);
    this.socket = socket;
    this.emit('socket', socket);
    socket.on('connect', () => this._flushPending());
    if (!socket.connecting) this._flushPending();
    let res = null;
    const req = this;
    const parser = new HTTPParser('response', {
      onHead(info) {
        if (info.statusCode >= 100 && info.statusCode < 200 && info.statusCode !== 101) {
          if (info.statusCode === 100) req.emit('continue');
          else req.emit('information', { statusCode: info.statusCode, statusMessage: info.statusMessage, headers: info.headers, rawHeaders: info.rawHeaders, httpVersion: `${info.versionMajor}.${info.versionMinor}` });
          return;
        }
        res = new IncomingMessage(socket);
        res.statusCode = info.statusCode;
        res.statusMessage = info.statusMessage;
        res.httpVersionMajor = info.versionMajor;
        res.httpVersionMinor = info.versionMinor;
        res.httpVersion = `${info.versionMajor}.${info.versionMinor}`;
        res.headers = info.headers;
        res.rawHeaders = info.rawHeaders;
        res.req = req;
        if (info.upgrade) return;
        req.res = res;
        const hadListener = req.emit('response', res);
        if (!hadListener) res._dump();
        return req.method === 'HEAD' ? 'skipBody' : undefined;
      },
      onBody(chunk) {
        res?.push(chunk);
      },
      onDone() {
        if (res) {
          res.complete = true;
          res.push(null);
        }
        req._release();
        socket.end();
      },
      onUpgrade(rest) {
        req._release();
        if (req.listenerCount('upgrade') > 0) req.emit('upgrade', res, socket, rest);
        else socket.destroy();
      },
      onError(err) {
        req._release();
        req.emit('error', err);
        socket.destroy();
      },
    });
    socket.on('data', (c) => parser.execute(c));
    socket.on('end', () => parser.finish());
    socket.on('error', (err) => {
      req._release();
      if (!res) req.emit('error', err);
      else res.destroy(err);
    });
    socket.on('close', () => {
      req._release();
      if (res && !res.complete) {
        res.aborted = true;
        res.emit('aborted');
        res.destroy(codeErr(Error, 'ECONNRESET', 'aborted'));
      }
      req.emit('close');
    });
  }
  write(chunk, encoding, cb) {
    if (this._local || this._createConnection) return super.write(chunk, encoding, cb);
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (chunk != null && chunk !== '') this._body.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk));
    if (cb) process.nextTick(cb);
    return true;
  }
  end(chunk, encoding, cb) {
    if (this._local || this._createConnection) return super.end(chunk, encoding, cb);
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (chunk != null) this.write(chunk, encoding);
    if (this.writableEnded) return this;
    this.finished = true;
    this.writableEnded = true;
    if (cb) this.once('finish', cb);
    this._header = this._header || 'sent';
    this._fetchExternal();
    process.nextTick(() => {
      this.writableFinished = true;
      this.emit('finish');
    });
    return this;
  }
  async _fetchExternal() {
    const url = `${this.protocol}//${this.host.includes(':') ? `[${this.host}]` : this.host}${(this.protocol === 'https:' && this.port === 443) || (this.protocol === 'http:' && this.port === 80) ? '' : ':' + this.port}${this.path}`;
    const headers = new Headers();
    for (const k in this._hdrs) {
      const [name, value] = this._hdrs[k];
      if (['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive'].includes(k)) continue;
      if (k === 'cookie') headers.set('x-owc-cookie', Array.isArray(value) ? value.join('; ') : String(value));
      else for (const v of [].concat(value)) headers.append(name, String(v));
    }
    const body = this._body.length ? Buffer.concat(this._body) : undefined;
    const fakeSocket = new EventEmitter();
    Object.assign(fakeSocket, {
      remoteAddress: this.host,
      remotePort: this.port,
      encrypted: this.protocol === 'https:',
      setTimeout() {},
      setNoDelay() {},
      setKeepAlive() {},
      destroy() {},
      end() {},
      ref() {},
      unref() {},
      writable: false,
    });
    this.socket = fakeSocket;
    this.emit('socket', fakeSocket);
    this._abort = new AbortController();
    let resp;
    try {
      resp = await externalFetch(url, { method: this.method, headers, body: ['GET', 'HEAD'].includes(this.method) ? undefined : body, redirect: 'manual', signal: this._abort.signal });
    } catch (e) {
      this._release();
      if (this.destroyed) return;
      const err = codeErr(Error, e.name === 'AbortError' ? 'ECONNRESET' : 'ENOTFOUND', e.name === 'AbortError' ? 'socket hang up' : `getaddrinfo ENOTFOUND ${this.host}`);
      err.cause = e;
      err.hostname = this.host;
      err.syscall = 'getaddrinfo';
      this.emit('error', err);
      return;
    }
    const res = new IncomingMessage(fakeSocket);
    res.statusCode = resp.status;
    res.statusMessage = resp.statusText || STATUS_CODES[resp.status] || '';
    res.req = this;
    const raw = [];
    const hdrs = Object.create(null);
    resp.headers.forEach((v, k) => {
      if (['content-encoding', 'content-length', 'x-owc-final-url', 'x-owc-status', 'x-owc-content-encoding', 'access-control-allow-origin', 'access-control-expose-headers', 'cross-origin-resource-policy', 'timing-allow-origin'].includes(k)) return;
      if (k === 'x-owc-set-cookie') {
        for (const c of splitCookies(v)) {
          raw.push('Set-Cookie', c);
          addHeader(hdrs, 'set-cookie', c);
        }
        return;
      }
      raw.push(k, v);
      addHeader(hdrs, k, v);
    });
    res.headers = hdrs;
    res.rawHeaders = raw;
    this.res = res;
    if (!this.emit('response', res)) res._dump();
    if (!resp.body || this.method === 'HEAD') {
      res.complete = true;
      res.push(null);
      this._release();
      return;
    }
    const reader = resp.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.push(Buffer.from(value));
      }
      res.complete = true;
      res.push(null);
    } catch (e) {
      res.destroy(e);
    } finally {
      this._release();
    }
  }
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    process.nextTick(() => this.emit('abort'));
    this.destroy();
  }
  destroy(err) {
    if (this.destroyed) return this;
    this.destroyed = true;
    this._release();
    this._abort?.abort();
    if (this.socket?.destroy) this.socket.destroy();
    if (err) process.nextTick(() => this.emit('error', err));
    process.nextTick(() => this.emit('close'));
    return this;
  }
  setTimeout(ms, cb) {
    if (cb) this.once('timeout', cb);
    if (this._timeoutTimer) globalThis.__owc_nativeClearTimeout(this._timeoutTimer);
    if (ms) this._timeoutTimer = globalThis.__owc_nativeSetTimeout(() => this.emit('timeout'), ms);
    this.once('response', () => this._timeoutTimer && globalThis.__owc_nativeClearTimeout(this._timeoutTimer));
    return this;
  }
  setNoDelay() {}
  setSocketKeepAlive() {}
}

function abortErr() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

function splitCookies(v) {
  // split comma-joined Set-Cookie values without breaking Expires dates
  return v.split(/,(?=\s*[^;=\s]+=)/).map((s) => s.trim()).filter(Boolean);
}

/** fetch() for external URLs, routed through the CORS proxy when configured. */
export function externalFetch(url, init) {
  const nativeFetch = globalThis.__owc_nativeFetch || fetch;
  const proxy = rt.config?.proxyUrl;
  const target = new URL(url);
  const sameOrigin = rt.config?.origin && target.origin === rt.config.origin;
  if (!proxy || sameOrigin) return nativeFetch(url, init);
  const p = new URL(proxy.replace(/\/$/, '') + '/proxy', rt.config.origin);
  p.searchParams.set('url', url);
  if (init?.redirect === 'manual') p.searchParams.set('redirect', 'manual');
  // Report the upstream URL like Node does, not the proxy's (`x-owc-final-url` is where the proxy
  // ended up after following redirects).
  return nativeFetch(p.toString(), { ...init, redirect: 'follow' }).then((res) => {
    const final = res.headers.get('x-owc-final-url') || target.href;
    Object.defineProperties(res, { url: { value: final }, redirected: { value: final !== target.href } });
    return res;
  });
}

export function request(input, options, cb) {
  return new ClientRequest(input, options, cb);
}

export function get(input, options, cb) {
  const req = request(input, options, cb);
  req.end();
  return req;
}

export function setMaxIdleHTTPParsers() {}

/** Node 26: non-throwing variants of validateHeaderName/validateHeaderValue. */
export function isValidHeaderName(name) {
  return typeof name === 'string' && name.length > 0 && TOKEN.test(name);
}
export function isValidHeaderValue(value) {
  return value !== undefined && !/[^\t\x20-\x7e\x80-\xff]/.test(String(value));
}

function wsKey(key) {
  const k = key instanceof Uint8Array ? key : ArrayBuffer.isView(key) ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength) : null;
  if (!k || k.length < 4) throw codeErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "key" argument must be a 4-byte Buffer, TypedArray, or DataView.');
  return k;
}
const bytesOf = (v, name) => {
  if (!ArrayBuffer.isView(v)) throw codeErr(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be an instance of Buffer, TypedArray, or DataView.`);
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
};
/** Node 26: RFC 6455 masking of `source` with the 4-byte `key` into `output` at `offset`. */
export function websocketMask(source, key, output, offset = 0, length) {
  const src = bytesOf(source, 'source');
  const out = bytesOf(output, 'output');
  const k = wsKey(key);
  const n = length ?? src.length;
  for (let i = 0; i < n; i++) out[offset + i] = src[i] ^ k[i & 3];
}
/** Node 26: unmask `buffer` in place. */
export function websocketUnmask(buffer, key) {
  const b = bytesOf(buffer, 'buffer');
  const k = wsKey(key);
  for (let i = 0; i < b.length; i++) b[i] ^= k[i & 3];
}
/**
 * Node 26: route http/https/fetch through HTTP(S)_PROXY. Outgoing requests already leave the
 * browser through fetch / the owc-proxy, so this is accepted without effect; returns the restore
 * function like Node.
 */
export function setGlobalProxyFromEnv(env = globalThis.process?.env ?? {}) {
  if (env === null || typeof env !== 'object') throw codeErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "proxyEnv" argument must be of type object.');
  return () => {};
}

const http = {
  METHODS, STATUS_CODES, maxHeaderSize, Agent, globalAgent, ClientRequest, IncomingMessage, OutgoingMessage,
  ServerResponse, Server, createServer, request, get, validateHeaderName, validateHeaderValue, setMaxIdleHTTPParsers,
  isValidHeaderName, isValidHeaderValue, websocketMask, websocketUnmask, setGlobalProxyFromEnv,
  WebSocket: globalThis.WebSocket, CloseEvent: globalThis.CloseEvent, MessageEvent: globalThis.MessageEvent,
};
export default http;
