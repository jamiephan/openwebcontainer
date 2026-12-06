// Host-side WebSocket bridge: a preview page's WebSocket (tunnelled to us through the
// Service Worker as a MessagePort) is turned into a real RFC 6455 client connection over
// a raw virtual-network socket, so in-container servers (`ws`, Vite HMR, ...) see a normal
// HTTP upgrade.

const enc = new TextEncoder();
const dec = new TextDecoder();

function concat(a, b) {
  if (!a.length) return b;
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
}

function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = new Uint8Array(head + 4 + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = 0x80 | len;
  else if (len < 65536) {
    out[1] = 0x80 | 126;
    out[2] = len >> 8;
    out[3] = len & 255;
  } else {
    out[1] = 0x80 | 127;
    new DataView(out.buffer).setBigUint64(2, BigInt(len));
  }
  const mask = crypto.getRandomValues(new Uint8Array(4));
  out.set(mask, head);
  for (let i = 0; i < len; i++) out[head + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

export class WsBridge {
  constructor(kernel) {
    this.kernel = kernel;
    this.conns = new Map(); // sock -> conn
  }

  open({ port, path, protocols, origin }, mp) {
    let sock;
    try {
      sock = this.kernel.rawConnect(port);
    } catch {
      mp.postMessage({ t: 'close', code: 1006, reason: 'connection refused', wasClean: false });
      return;
    }
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    const conn = { sock, mp, buf: new Uint8Array(0), open: false, frags: [], fragOp: 0, closed: false };
    this.conns.set(sock, conn);
    let req = `GET ${path || '/'} HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`;
    if (origin) req += `Origin: ${origin}\r\n`;
    if (protocols && protocols.length) req += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
    this.kernel.rawSend(sock, enc.encode(req + '\r\n'));
    mp.onmessage = (e) => {
      const m = e.data;
      if (conn.closed) return;
      if (m.t === 'send') {
        const isText = typeof m.data === 'string';
        if (globalThis.__OWC_WS_DEBUG) console.debug('[owc-ws] -> server', path, isText ? m.data.slice(0, 160) : '<binary>');
        this.kernel.rawSend(sock, frame(isText ? 1 : 2, isText ? enc.encode(m.data) : new Uint8Array(m.data)));
      } else if (m.t === 'close') {
        const reason = enc.encode(m.reason || '');
        const p = new Uint8Array(2 + reason.length);
        p[0] = (m.code || 1000) >> 8;
        p[1] = (m.code || 1000) & 255;
        p.set(reason, 2);
        this.kernel.rawSend(sock, frame(8, p));
        setTimeout(() => this._finish(conn, m.code || 1000, m.reason || '', true), 1000);
      }
    };
  }

  data(sock, bytes) {
    const conn = this.conns.get(sock);
    if (globalThis.__OWC_WS_DEBUG) console.debug('[owc-ws] raw <-', sock, bytes.length, conn ? (conn.open ? 'open' : 'handshake') : 'NO CONN');
    if (!conn) return;
    conn.buf = concat(conn.buf, bytes);
    if (!conn.open) {
      const s = dec.decode(conn.buf);
      const end = s.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = s.slice(0, end);
      const status = +(/^HTTP\/1\.\d (\d{3})/.exec(head)?.[1] || 0);
      if (status !== 101) {
        conn.mp.postMessage({ t: 'close', code: 1006, reason: `unexpected response ${status}`, wasClean: false });
        this._finish(conn, 1006, '', false, true);
        return;
      }
      const protocol = /\r\nsec-websocket-protocol:\s*([^\r\n]*)/i.exec(head)?.[1] || '';
      conn.open = true;
      conn.buf = conn.buf.subarray(enc.encode(s.slice(0, end + 4)).length);
      conn.mp.postMessage({ t: 'open', protocol });
    }
    this._parse(conn);
  }

  _parse(conn) {
    for (;;) {
      const b = conn.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80;
      const op = b[0] & 0x0f;
      const masked = b[1] & 0x80;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = (b[2] << 8) | b[3];
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(new DataView(b.buffer, b.byteOffset).getBigUint64(2));
        off = 10;
      }
      const maskKey = masked ? b.subarray(off, off + 4) : null;
      if (masked) off += 4;
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      conn.buf = b.subarray(off + len);
      if (op === 8) {
        const code = payload.length >= 2 ? (payload[0] << 8) | payload[1] : 1005;
        const reason = payload.length > 2 ? dec.decode(payload.subarray(2)) : '';
        try {
          this.kernel.rawSend(conn.sock, frame(8, payload.subarray(0, 2)));
        } catch {}
        this._finish(conn, code, reason, true);
        return;
      }
      if (op === 9) {
        this.kernel.rawSend(conn.sock, frame(10, payload));
        continue;
      }
      if (op === 10) continue;
      if (op === 0) {
        conn.frags.push(payload);
      } else {
        conn.fragOp = op;
        conn.frags = [payload];
      }
      if (fin) {
        const total = conn.frags.reduce((n, f) => n + f.length, 0);
        const all = new Uint8Array(total);
        let o = 0;
        for (const f of conn.frags) {
          all.set(f, o);
          o += f.length;
        }
        conn.frags = [];
        if (globalThis.__OWC_WS_DEBUG) console.debug('[owc-ws] <- server', conn.fragOp === 1 ? dec.decode(all).slice(0, 160) : '<binary ' + all.length + '>');
        if (conn.fragOp === 1) conn.mp.postMessage({ t: 'message', data: dec.decode(all) });
        else conn.mp.postMessage({ t: 'message', data: all.buffer }, [all.buffer]);
      }
    }
  }

  closed(sock) {
    const conn = this.conns.get(sock);
    if (conn) this._finish(conn, 1006, '', false, true);
  }

  _finish(conn, code, reason, wasClean, remoteGone = false) {
    if (conn.closed) return;
    conn.closed = true;
    this.conns.delete(conn.sock);
    conn.mp.postMessage({ t: 'close', code, reason, wasClean });
    if (!remoteGone) {
      try {
        this.kernel.rawClose(conn.sock);
      } catch {}
    }
  }
}
