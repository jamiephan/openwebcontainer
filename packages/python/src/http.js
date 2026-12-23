// Connections to the outside world. A browser has no TCP, but it can make HTTP requests, so the
// other end of such a connection is played here: it reads the HTTP/1.1 request that Python wrote,
// performs it with `fetchSync`, and answers with the response. That way everything built on
// sockets works: urllib, http.client, requests, httpx, pip. Other protocols get a reset.
import process from 'node:process';
import { fetchSync } from 'owc:host';

const enc = new TextEncoder();
const dec = new TextDecoder('latin1');

/** Sent by _ssl.py instead of a TLS handshake: the browser encrypts and verifies the connection. */
export const TLS_HELLO = '\0owc-tls\n';

// Set by the browser, or describing the connection to it
const DROP_REQUEST = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'te', 'expect', 'user-agent', 'origin', 'referer', 'pragma', 'cache-control', 'proxy-connection']);
const DROP_RESPONSE = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'x-owc-final-url', 'x-owc-status', 'x-owc-content-encoding', 'x-owc-cache',
  'access-control-allow-origin', 'access-control-expose-headers', 'cross-origin-resource-policy', 'timing-allow-origin',
]);

export const concat = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};
const reset = (message) => Object.assign(new Error(message), { code: 'ECONNRESET' });

/** An errno has no room for the reason, and "connection reset" alone would be a riddle. */
const onlyHttp = (host, port) => `python: ${host}:${port}: only HTTP and HTTPS connections can leave the browser\n`;

export class RemoteHttp {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.tls = false;
    this.input = new Uint8Array(0);
    this.output = [];
    this.continued = false;
    this.requested = false;
    this.closed = false;
    this.error = null;
  }

  write(bytes) {
    if (this.error) throw this.error;
    if (this.closed) throw Object.assign(new Error('closed'), { code: 'EPIPE' });
    this.input = concat([this.input, bytes]);
    try {
      while (this._request());
    } catch (e) {
      // The request was written; like a real network, reading the response reports the failure.
      this.error = e.code ? e : reset(e.message);
    }
    return bytes.length;
  }

  get readable() {
    return this.output.length > 0 || this.closed || !!this.error;
  }

  /** The program waits for the other end to speak first, which HTTP servers don't. */
  silent() {
    process.stderr.write(onlyHttp(this.host, this.port));
  }

  /** Bytes, empty at the end of the stream, null when there is nothing to read yet. */
  read(len, peek) {
    const first = this.output[0];
    if (!first) {
      if (this.error) throw this.error;
      return this.closed ? new Uint8Array(0) : null;
    }
    const part = first.subarray(0, len);
    if (!peek) {
      if (part.length === first.length) this.output.shift();
      else this.output[0] = first.subarray(part.length);
    }
    return part;
  }

  _refuse() {
    process.stderr.write(onlyHttp(this.host, this.port));
    throw reset('not HTTP');
  }

  /** Handle one complete request in the input; false when more bytes are needed. */
  _request() {
    if (!this.input.length) return false;
    if (this.input[0] === 0) {
      if (this.input.length < TLS_HELLO.length) return false;
      if (dec.decode(this.input.subarray(0, TLS_HELLO.length)) !== TLS_HELLO) this._refuse();
      this.tls = true;
      this.input = this.input.slice(TLS_HELLO.length);
      return true;
    }
    const text = dec.decode(this.input.subarray(0, 1 << 17));
    const end = text.indexOf('\r\n\r\n');
    if (!/^[A-Z]{1,20}( |$)/.test(text.slice(0, 21))) this._refuse();
    if (end < 0) return false;
    const [line, ...rest] = text.slice(0, end).split('\r\n');
    const [method, target] = line.split(' ');
    const headers = rest.map((h) => [h.slice(0, h.indexOf(':')).toLowerCase(), h.slice(h.indexOf(':') + 1).trim()]);
    const header = (name) => headers.find(([k]) => k === name)?.[1];

    const body = this._body(end + 4, header('content-length'), header('transfer-encoding'));
    if (!body) {
      if (!this.continued && /100-continue/i.test(header('expect') ?? '')) {
        this.continued = true;
        this.output.push(enc.encode('HTTP/1.1 100 Continue\r\n\r\n'));
      }
      return false;
    }
    this.continued = false;
    this.input = this.input.slice(body.end);
    this._respond(method, target, headers, body.bytes, header('connection'));
    return true;
  }

  _body(start, length, encoding) {
    if (!/chunked/i.test(encoding ?? '')) {
      const end = start + Number(length ?? 0);
      return this.input.length < end ? null : { bytes: this.input.slice(start, end), end };
    }
    const chunks = [];
    for (let at = start; ; ) {
      const eol = this.input.indexOf(10, at);
      if (eol < 0) return null;
      const size = parseInt(dec.decode(this.input.subarray(at, eol)), 16);
      if (Number.isNaN(size)) throw reset('bad chunk');
      at = eol + 1;
      if (this.input.length < at + size + 2) return null;
      if (size === 0) return { bytes: concat(chunks), end: at + 2 };
      chunks.push(this.input.slice(at, at + size));
      at += size + 2;
    }
  }

  _respond(method, target, headers, body, connection) {
    if (method === 'CONNECT') throw reset('proxies are not supported');
    const scheme = this.tls ? 'https' : 'http';
    // The name the client asked for: connections to an address send it in Host.
    const authority = headers.find(([k]) => k === 'host')?.[1] ?? `${this.host}:${this.port}`;
    const url = /^https?:/i.test(target) ? target : `${scheme}://${authority}${target}`;
    const send = {};
    for (const [k, v] of headers) {
      if (DROP_REQUEST.has(k)) continue;
      const name = k === 'cookie' ? 'x-owc-cookie' : k;
      send[name] = name in send ? `${send[name]}, ${v}` : v;
    }
    this.requested = true;
    const r = fetchSync(url, { method, headers: send, body: body.length ? body : undefined });
    const lines = [`HTTP/1.1 ${r.status} ${r.statusText || 'OK'}`];
    for (const [k, v] of r.headers) {
      if (k === 'x-owc-set-cookie') for (const c of v.split(/,(?=\s*[^;,\s]+=)/)) lines.push(`set-cookie: ${c.trim()}`);
      else if (!DROP_RESPONSE.has(k)) lines.push(`${k}: ${v}`);
    }
    const bare = method === 'HEAD' || r.status === 204 || r.status === 304;
    if (!bare) lines.push(`content-length: ${r.body.length}`);
    const close = /close/i.test(connection ?? '');
    if (close) lines.push('connection: close');
    this.output.push(enc.encode(`${lines.join('\r\n')}\r\n\r\n`));
    if (!bare && r.body.length) this.output.push(r.body);
    if (close) this.closed = true;
  }
}
