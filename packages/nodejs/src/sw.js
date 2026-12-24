// OpenWebContainer Service Worker.
//
// Two jobs:
//  1. Serve ES modules to process workers: `<scope>/__owc/vm/<cid>/{fs,builtin,missing}/...`
//     is answered by the kernel (on the page that owns container <cid>).
//  2. Preview servers: `<scope>/__owc/p/<cid>-<port>/...` is turned into an HTTP request on
//     the container's virtual network and the response is streamed back. Requests from a
//     preview page for absolute paths (e.g. `/style.css`) are routed back into the preview.

const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/\/$/, '');
const VM_RE = new RegExp(`^${SCOPE_PATH}/__owc/vm/([a-z0-9]+)/(fs|builtin|missing)(/.*)?$`);
const PREVIEW_RE = new RegExp(`^${SCOPE_PATH}/__owc/p/([a-z0-9]+)-(\\d+)(/.*)?$`);
const hosts = new Map(); // cid -> client id

// Injected into every HTML document served to a preview. It routes the page's WebSockets
// and fetch()/XHR calls to localhost:<port> back into the container's virtual network.
function previewRuntime(CID, PORT, SCOPE) {
  if (window.__owcPreview) return;
  window.__owcPreview = true;
  const LOCAL = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', location.hostname]);
  const PREFIX = SCOPE + '/__owc/p/' + CID + '-' + PORT;
  const NativeWS = window.WebSocket;
  const targetOf = (u) => {
    let port = u.port ? +u.port : u.protocol === 'wss:' || u.protocol === 'https:' ? 443 : 80;
    let path = u.pathname + u.search;
    if (u.host === location.host) {
      port = PORT;
      if (path.startsWith(PREFIX)) path = path.slice(PREFIX.length) || '/';
    }
    return { port, path };
  };
  class OwcWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      const u = new URL(url, location.href);
      if (!LOCAL.has(u.hostname) || !navigator.serviceWorker || !navigator.serviceWorker.controller) return new NativeWS(url, protocols);
      this.url = u.href;
      this.readyState = 0;
      this.protocol = '';
      this.extensions = '';
      this.bufferedAmount = 0;
      this.binaryType = 'blob';
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      const { port, path } = targetOf(u);
      const ch = new MessageChannel();
      this._p = ch.port1;
      ch.port1.onmessage = (e) => this._on(e.data);
      navigator.serviceWorker.controller.postMessage({ type: 'owc-ws', cid: CID, port, path, protocols: protocols == null ? [] : [].concat(protocols), origin: 'http://localhost:' + PORT }, [ch.port2]);
    }
    _fire(type, init) {
      const ev = type === 'message' ? new MessageEvent('message', init) : type === 'close' ? new CloseEvent('close', init) : new Event(type);
      if (typeof this['on' + type] === 'function') this['on' + type](ev);
      this.dispatchEvent(ev);
    }
    _on(m) {
      if (m.t === 'open') {
        this.readyState = 1;
        this.protocol = m.protocol || '';
        this._fire('open');
      } else if (m.t === 'message') {
        let d = m.data;
        if (typeof d !== 'string' && this.binaryType === 'blob') d = new Blob([d]);
        this._fire('message', { data: d, origin: new URL(this.url).origin });
      } else if (m.t === 'close') {
        const was = this.readyState;
        this.readyState = 3;
        if (!m.wasClean && was === 0) this._fire('error');
        this._fire('close', { code: m.code, reason: m.reason || '', wasClean: !!m.wasClean });
      }
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
      if (this.readyState !== 1) return;
      if (data instanceof Blob) return void data.arrayBuffer().then((b) => this._p.postMessage({ t: 'send', data: b }, [b]));
      if (ArrayBuffer.isView(data)) data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      this._p.postMessage({ t: 'send', data });
    }
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this._p.postMessage({ t: 'close', code, reason });
    }
  }
  for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
    OwcWebSocket[k] = v;
    OwcWebSocket.prototype[k] = v;
  }
  window.WebSocket = OwcWebSocket;
  const rewrite = (url) => {
    try {
      const u = new URL(url, location.href);
      if (u.host !== location.host && LOCAL.has(u.hostname) && /^https?:$/.test(u.protocol)) {
        const { port, path } = targetOf(u);
        return location.origin + SCOPE + '/__owc/p/' + CID + '-' + port + path + u.hash;
      }
    } catch {}
    return null;
  };
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const r = rewrite(url);
    if (r) input = typeof input === 'string' || input instanceof URL ? r : new Request(r, input);
    return nativeFetch.call(this, input, init);
  };
  const xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return xhrOpen.call(this, method, rewrite(url) || url, ...rest);
  };
}
const runtimeTag = (cid, port) => '<script>(' + previewRuntime.toString() + ')(' + JSON.stringify(cid) + ',' + Number(port) + ',' + JSON.stringify(SCOPE_PATH) + ')</script>';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e) => {
  const d = e.data;
  if (d && d.type === 'owc-register' && e.source) {
    hosts.set(d.cid, e.source.id);
    e.ports[0]?.postMessage({ ok: true });
  } else if (d && d.type === 'owc-ws' && e.ports[0]) {
    const mp = e.ports[0];
    e.waitUntil(
      getHost(d.cid).then((host) => {
        if (host) host.postMessage(d, [mp]);
        else mp.postMessage({ t: 'close', code: 1006, reason: 'container not running', wasClean: false });
      }),
    );
  } else if (d && d.type === 'owc-claim') {
    e.waitUntil(self.clients.claim());
  }
});

function ask(client, msg, transfer = [], timeout = 0) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    let t;
    ch.port1.onmessage = (ev) => {
      if (t) clearTimeout(t);
      resolve(ev.data);
    };
    if (timeout) t = setTimeout(() => reject(new Error('timeout')), timeout);
    client.postMessage(msg, [ch.port2, ...transfer]);
  });
}

async function getHost(cid) {
  const id = hosts.get(cid);
  if (id) {
    const c = await self.clients.get(id);
    if (c) return c;
    hosts.delete(cid);
  }
  // Ask every window; only the one running this container answers (the others ignore pings for
  // a cid that is not theirs), so take the first answer instead of waiting for the timeouts.
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const found = await Promise.any(all.map((c) => ask(c, { type: 'owc-ping', cid }, [], 1500).then((r) => (r && r.ok ? c : Promise.reject())))).catch(() => null);
  if (found) hosts.set(cid, found.id);
  return found;
}

const SEC_HEADERS = {
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'cross-origin',
  'cross-origin-opener-policy': 'same-origin',
};

async function serveModule(cid, kind, rest, search) {
  const host = await getHost(cid);
  if (!host) {
    return new Response(`throw new Error('OpenWebContainer: container ${cid} is not running (host page closed?)')`, {
      status: 503,
      headers: { 'content-type': 'text/javascript', ...SEC_HEADERS },
    });
  }
  const r = await ask(host, { type: 'owc-module', cid, kind, rest: rest || '', query: search.replace(/^\?/, '') });
  return new Response(r.body, {
    status: r.status,
    headers: { 'content-type': r.contentType, 'cache-control': 'no-store', ...SEC_HEADERS },
  });
}

// `retry`: poll the same URL and reload once it stops answering 502 (the server came up).
const RETRY_SCRIPT = `<script>(function poll(){setTimeout(function(){fetch(location.href,{method:'HEAD',cache:'no-store'}).then(function(r){if(r.status!==502)location.reload();else poll()},poll)},1000)})()</script>`;

function errorPage(status, title, detail, retry = false) {
  const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font:14px system-ui,sans-serif;color:#ddd;background:#111;display:grid;place-items:center;height:100vh;margin:0}main{max-width:40em;padding:2em}h1{font-size:18px}code{color:#9cf}</style><main><h1>${title}</h1><p>${detail}</p></main>${retry ? RETRY_SCRIPT : ''}`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS } });
}

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);

async function proxyPreview(cid, port, pathAndQuery, request) {
  const host = await getHost(cid);
  if (!host) return errorPage(503, 'Preview unavailable', `The page running container <code>${cid}</code> is not open.`);
  const method = request.method;
  const body = method === 'GET' || method === 'HEAD' ? null : await request.arrayBuffer();
  const prefix = `${SCOPE_PATH}/__owc/p/${cid}-${port}`;
  // The dev server must see the request as coming from its own localhost origin (Next.js
  // allowedDevOrigins, Vite's CSRF/host checks): map the host page's Origin/Referer onto it.
  const local = `http://localhost:${port}`;
  const toLocal = (u) => {
    if (!u.startsWith(self.location.origin)) return u;
    const rest = u.slice(self.location.origin.length);
    return local + (rest.startsWith(prefix) ? rest.slice(prefix.length) || '/' : rest || '/');
  };
  const headers = [];
  request.headers.forEach((v, k) => {
    if (HOP.has(k)) return;
    if (k === 'origin') v = v === self.location.origin ? local : v;
    else if (k === 'referer') v = toLocal(v);
    headers.push([k, v]);
  });
  headers.push(['host', `localhost:${port}`]);
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    let controller;
    let headDone = false;
    let inject = null;
    let htmlChunks = null;
    const stream = new ReadableStream({
      start(c) {
        controller = c;
      },
      cancel() {
        ch.port1.postMessage({ t: 'abort' });
      },
    });
    ch.port1.onmessage = (ev) => {
      const m = ev.data;
      if (m.t === 'head') {
        headDone = true;
        const h = new Headers();
        for (const [k, v] of m.headers) {
          const lk = k.toLowerCase();
          if (HOP.has(lk) || lk === 'set-cookie' /* kept by the kernel worker */ || lk.startsWith('cross-origin-')) continue;
          if (lk === 'location') {
            try {
              const loc = new URL(v, `http://localhost:${port}`);
              if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(loc.hostname) && (!loc.port || +loc.port === +port || loc.port === '')) {
                h.append(k, prefix + loc.pathname + loc.search + loc.hash);
                continue;
              }
              if (v.startsWith('/') && !v.startsWith('//')) {
                h.append(k, prefix + v);
                continue;
              }
            } catch {}
          }
          try {
            h.append(k, v);
          } catch {}
        }
        for (const [k, v] of Object.entries(SEC_HEADERS)) h.set(k, v);
        const isHtml = /text\/html/i.test(h.get('content-type') || '');
        const nullBody = method === 'HEAD' || [101, 204, 205, 304].includes(m.status);
        const isDocument = request.mode === 'navigate' || request.destination === 'document' || request.destination === 'iframe';
        if (isHtml && !nullBody && isDocument) {
          inject = runtimeTag(cid, port) + (m.inject || '');
          htmlChunks = [];
          h.delete('content-length');
          stream.__headers = h;
          stream.__status = m.status;
          return;
        }
        resolve(new Response(nullBody ? null : stream, { status: m.status < 200 ? 200 : m.status, headers: h }));
      } else if (m.t === 'chunk') {
        if (htmlChunks) htmlChunks.push(new Uint8Array(m.data));
        else controller.enqueue(new Uint8Array(m.data));
      } else if (m.t === 'end') {
        if (!headDone) {
          resolve(errorPage(502, `Nothing is listening on port ${port}`, `Start a server in the container (e.g. <code>npm run dev</code>); this page reloads when it is up. <br><small>${m.error || ''}</small>`, true));
          return;
        }
        if (htmlChunks) {
          const total = htmlChunks.reduce((n, c) => n + c.length, 0);
          const all = new Uint8Array(total);
          let off = 0;
          for (const c of htmlChunks) {
            all.set(c, off);
            off += c.length;
          }
          let html = new TextDecoder().decode(all);
          html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (t) => t + inject) : inject + html;
          resolve(new Response(html, { status: stream.__status, headers: stream.__headers }));
          return;
        }
        if (m.error) controller.error(new Error(m.error));
        else controller.close();
      }
    };
    host.postMessage({ type: 'owc-http', cid, port, method, path: pathAndQuery, headers, body, credentials: request.credentials }, [ch.port2, ...(body ? [body] : [])]);
  });
}

function previewFromUrl(u) {
  try {
    const m = PREVIEW_RE.exec(new URL(u).pathname);
    return m ? { cid: m[1], port: m[2] } : null;
  } catch {
    return null;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  let m = VM_RE.exec(url.pathname);
  if (m) {
    event.respondWith(serveModule(m[1], m[2], m[3] || '', url.search));
    return;
  }
  m = PREVIEW_RE.exec(url.pathname);
  if (m) {
    event.respondWith(proxyPreview(m[1], m[2], (m[3] || '/') + url.search, req));
    return;
  }
  if (url.pathname.startsWith(`${SCOPE_PATH}/__owc/`)) return; // proxy endpoints etc.
  // Absolute-path requests made by a preview page (e.g. <link href="/style.css">).
  const fromPreview = previewFromUrl(req.referrer);
  if (fromPreview) {
    const rel = url.pathname.slice(SCOPE_PATH.length) || '/';
    if (req.mode === 'navigate') {
      // 307 keeps the method and body, so <form method="post" action="/path"> works.
      event.respondWith(Response.redirect(`${SCOPE_PATH}/__owc/p/${fromPreview.cid}-${fromPreview.port}${rel}${url.search}`, 307));
    } else {
      event.respondWith(proxyPreview(fromPreview.cid, fromPreview.port, rel + url.search, req));
    }
    return;
  }
  if (event.clientId) {
    event.respondWith(
      (async () => {
        const client = await self.clients.get(event.clientId);
        const p = client && previewFromUrl(client.url);
        if (p) return proxyPreview(p.cid, p.port, (url.pathname.slice(SCOPE_PATH.length) || '/') + url.search, req);
        return fetch(req);
      })(),
    );
  }
});
