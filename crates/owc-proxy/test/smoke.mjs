#!/usr/bin/env node
// Smoke tests for owc-proxy. Node >= 22, no dependencies.
//
//   node test/smoke.mjs [baseUrl] [--block-private] [--no-public-relay] [--no-static]
//
// Default baseUrl: http://127.0.0.1:8799
//   (default mode)     expects BLOCK_PRIVATE=false (e.g. via .dev.vars) and
//                      relays to local TCP servers on 127.0.0.1.
//   --block-private    expects BLOCK_PRIVATE=true: private targets must be 403
//                      and the local relay tests are skipped.
//   --no-public-relay  skip relays to example.com:80/443.
//   --no-static        skip the static asset COOP/COEP check.
//
// Soft checks (depend on third-party behaviour or the Cache API, which is a
// no-op on *.workers.dev) report WARN instead of FAIL.
// Exit code is non-zero if any hard check fails.

import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const BASE = (args.find((a) => !a.startsWith('--')) || 'http://127.0.0.1:8799').replace(/\/$/, '');
const BLOCK_PRIVATE = flags.has('--block-private');
const WS_BASE = BASE.replace(/^http/, 'ws');

const results = [];
async function check(name, fn, { soft = false } = {}) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, status: 'pass' });
    console.log(`PASS  ${name} (${Date.now() - t0}ms)${note ? ` - ${note}` : ''}`);
  } catch (e) {
    results.push({ name, status: soft ? 'warn' : 'fail' });
    console.log(`${soft ? 'WARN' : 'FAIL'}  ${name} (${Date.now() - t0}ms) - ${e && e.message ? e.message : e}`);
  }
}
function skip(name, why) {
  console.log(`SKIP  ${name} - ${why}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(a, b, what) {
  if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

const proxyUrl = (u, extra = '') => `${BASE}/__owc/proxy?url=${encodeURIComponent(u)}${extra}`;
function assertCors(res) {
  eq(res.headers.get('access-control-allow-origin'), '*', 'access-control-allow-origin');
  eq(res.headers.get('access-control-expose-headers'), '*', 'access-control-expose-headers');
  eq(res.headers.get('cross-origin-resource-policy'), 'cross-origin', 'cross-origin-resource-policy');
  eq(res.headers.get('timing-allow-origin'), '*', 'timing-allow-origin');
}
const sha = (alg, buf, enc = 'hex') => crypto.createHash(alg).update(buf).digest(enc);
const upgradeHeaders = () => ({
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
});

// Raw HTTP request (lets us send Upgrade headers that fetch() forbids).
function rawRequest(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

// Open a relay WebSocket; resolves once open.
function openRelay(query, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/__owc/relay?${query}`);
    ws.binaryType = 'arraybuffer';
    const state = { ws, chunks: [], closed: null, waiters: [] };
    const timer = setTimeout(() => reject(new Error('relay open timeout')), timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(state);
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      reject(new Error(`websocket error: ${e.message || 'connection failed'}`));
    };
    ws.onmessage = (ev) => {
      state.chunks.push(Buffer.from(ev.data));
      state.waiters.forEach((w) => w());
    };
    ws.onclose = (ev) => {
      state.closed = { code: ev.code, reason: ev.reason };
      state.waiters.forEach((w) => w());
    };
  });
}
function waitFor(state, pred, timeoutMs = 15000, what = 'condition') {
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) {
        cleanup();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for ${what}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      state.waiters = state.waiters.filter((w) => w !== tick);
    };
    state.waiters.push(tick);
    tick();
  });
}
const received = (s) => Buffer.concat(s.chunks);

function listen(handler) {
  return new Promise((resolve) => {
    const srv = net.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// ---------------------------------------------------------------------------

await check('health', async () => {
  const res = await fetch(`${BASE}/__owc/health`);
  eq(res.status, 200, 'status');
  const j = await res.json();
  eq(j.ok, true, 'ok');
  eq(j.name, 'owc-proxy', 'name');
  eq(/^\d+\.\d+\.\d+/.test(j.version), true, `version ${j.version} is semver`);
  eq(typeof j.relay, 'boolean', 'typeof relay');
  assertCors(res);
  return `relay=${j.relay}`;
});

if (flags.has('--no-static')) skip('static asset COOP/COEP', '--no-static');
else
  await check('static asset / has COOP/COEP', async () => {
    const res = await fetch(`${BASE}/`);
    eq(res.status, 200, 'status');
    eq(res.headers.get('cross-origin-opener-policy'), 'same-origin', 'COOP');
    eq(res.headers.get('cross-origin-embedder-policy'), 'require-corp', 'COEP');
    assert((res.headers.get('content-type') || '').includes('text/html'), 'content-type html');
  });

await check('unknown path -> 404 JSON', async () => {
  const res = await fetch(`${BASE}/__owc/does-not-exist`);
  eq(res.status, 404, 'status');
  const j = await res.json();
  eq(j.ok, false, 'ok');
  eq(res.headers.get('cross-origin-resource-policy'), 'cross-origin', 'CORP');
});

// --- HTTP proxy -------------------------------------------------------------

await check('proxy GET https://example.com', async () => {
  const res = await fetch(proxyUrl('https://example.com/'));
  eq(res.status, 200, 'status');
  assertCors(res);
  eq(res.headers.get('x-owc-final-url'), 'https://example.com/', 'x-owc-final-url');
  eq(res.headers.get('x-owc-status'), '200', 'x-owc-status');
  const body = await res.text();
  assert(body.includes('Example Domain'), 'body should contain "Example Domain"');
  return `${body.length} bytes`;
});

await check('proxy POST echo (httpbin.org/post, fallback postman-echo.com)', async () => {
  const payload = JSON.stringify({ hello: 'world', n: 42 });
  const send = (u) =>
    fetch(proxyUrl(u), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-owc-cookie': 'owc_a=1; owc_b=2',
        'x-custom-header': 'kept',
        cookie: 'site_session=must-not-leak',
        origin: 'https://should-be-dropped.example',
        referer: 'https://should-be-dropped.example/page',
      },
      body: payload,
    });
  let res, used;
  for (const u of ['https://httpbin.org/post', 'https://postman-echo.com/post']) {
    try {
      res = await send(u);
      used = u;
      if (res.status === 200) break;
    } catch {}
  }
  assert(res, 'no echo endpoint reachable');
  eq(res.status, 200, `status from ${used}`);
  assertCors(res);
  const j = await res.json();
  const data = typeof j.data === 'string' ? JSON.parse(j.data) : j.json || j.data;
  eq(JSON.stringify(data), payload, 'echoed body');
  const h = Object.fromEntries(Object.entries(j.headers).map(([k, v]) => [k.toLowerCase(), v]));
  eq(h['cookie'], 'owc_a=1; owc_b=2', 'x-owc-cookie forwarded as cookie (and real cookie dropped)');
  eq(h['x-custom-header'], 'kept', 'custom header');
  assert(!('origin' in h), 'origin must not be forwarded');
  assert(!('referer' in h), 'referer must not be forwarded');
  return used;
});

await check(
  'proxy set-cookie -> x-owc-set-cookie',
  async () => {
    const res = await fetch(proxyUrl('https://httpbin.org/cookies/set?owc_test=yes'));
    const sc = res.headers.get('x-owc-set-cookie') || '';
    assert(sc.includes('owc_test=yes'), `x-owc-set-cookie missing (got ${JSON.stringify(sc)})`);
    assert(!res.headers.get('set-cookie'), 'set-cookie must be stripped');
    eq(res.headers.get('x-owc-final-url'), 'https://httpbin.org/cookies', 'followed redirect');
  },
  { soft: true },
);

await check('proxy follows redirect http://github.com -> https', async () => {
  const res = await fetch(proxyUrl('http://github.com/'));
  eq(res.status, 200, 'status');
  const fin = res.headers.get('x-owc-final-url');
  assert(fin && fin.startsWith('https://github.com/'), `x-owc-final-url = ${fin}`);
  assert(!res.headers.get('content-security-policy'), 'CSP stripped');
  assert(!res.headers.get('strict-transport-security'), 'HSTS stripped');
  assert(!res.headers.get('x-frame-options'), 'XFO stripped');
  await res.arrayBuffer();
  return fin;
});

await check('proxy redirect=manual returns 3xx', async () => {
  const res = await fetch(proxyUrl('http://github.com/', '&redirect=manual'), { redirect: 'manual' });
  assert(res.status >= 300 && res.status < 400, `status ${res.status}`);
  assert((res.headers.get('location') || '').startsWith('https://github.com'), 'location header');
  eq(res.headers.get('x-owc-final-url'), 'http://github.com/', 'x-owc-final-url');
  return `${res.status} -> ${res.headers.get('location')}`;
});

await check(
  'proxy decodes upstream gzip, drops content-encoding',
  async () => {
    // accept-encoding: identity so the runtime does not re-compress for transport
    const res = await fetch(proxyUrl('https://httpbin.org/gzip'), { headers: { 'accept-encoding': 'identity' } });
    eq(res.status, 200, 'status');
    eq(res.headers.get('content-encoding'), null, 'content-encoding');
    eq(res.headers.get('x-owc-content-encoding'), 'gzip', 'x-owc-content-encoding');
    const j = await res.json();
    eq(j.gzipped, true, 'gzipped');
  },
  { soft: true },
);

await check('proxy OPTIONS preflight', async () => {
  const res = await fetch(proxyUrl('https://example.com/'), {
    method: 'OPTIONS',
    headers: { 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-owc-cookie,content-type' },
  });
  eq(res.status, 204, 'status');
  eq(res.headers.get('access-control-allow-origin'), '*', 'ACAO');
  eq(res.headers.get('access-control-allow-methods'), 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS', 'ACAM');
  eq(res.headers.get('access-control-allow-headers'), 'x-owc-cookie,content-type', 'ACAH');
  eq(res.headers.get('access-control-max-age'), '86400', 'max-age');
});

await check('proxy rejects bad urls with 400 JSON', async () => {
  for (const q of ['', '?url=', '?url=not-a-url', `?url=${encodeURIComponent('ftp://example.com/')}`, `?url=${encodeURIComponent('file:///etc/passwd')}`]) {
    const res = await fetch(`${BASE}/__owc/proxy${q}`);
    eq(res.status, 400, `status for ${q || '(none)'}`);
    const j = await res.json();
    eq(j.ok, false, 'ok');
    assert(typeof j.error === 'string', 'error message');
  }
});

// --- npm mirror -------------------------------------------------------------

let expressMeta;
await check('npm abbreviated metadata /__owc/npm/express', async () => {
  const res = await fetch(`${BASE}/__owc/npm/express`, {
    headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*' },
  });
  eq(res.status, 200, 'status');
  assertCors(res);
  const ct = res.headers.get('content-type') || '';
  assert(ct.includes('application/vnd.npm.install-v1+json'), `content-type ${ct}`);
  expressMeta = await res.json();
  eq(expressMeta.name, 'express', 'name');
  assert(expressMeta.versions['4.21.2'], 'has 4.21.2');
  assert(!('readme' in expressMeta), 'abbreviated doc has no readme');
  return `${Object.keys(expressMeta.versions).length} versions, cache=${res.headers.get('x-owc-cache')}`;
});

const TGZ = 'express/-/express-4.21.2.tgz';
await check(`npm tarball /__owc/npm/${TGZ} bytes intact`, async () => {
  const res = await fetch(`${BASE}/__owc/npm/${TGZ}`);
  eq(res.status, 200, 'status');
  assertCors(res);
  const buf = Buffer.from(await res.arrayBuffer());
  eq(buf[0], 0x1f, 'byte 0');
  eq(buf[1], 0x8b, 'byte 1');
  const up = Buffer.from(await (await fetch(`https://registry.npmjs.org/${TGZ}`)).arrayBuffer());
  eq(sha('sha256', buf), sha('sha256', up), 'sha256 vs upstream');
  const dist = expressMeta?.versions?.['4.21.2']?.dist;
  if (dist) {
    eq(sha('sha1', buf), dist.shasum, 'dist.shasum');
    eq(`sha512-${sha('sha512', buf, 'base64')}`, dist.integrity, 'dist.integrity');
  }
  return `${buf.length} bytes, sha1 ${sha('sha1', buf)}, cache=${res.headers.get('x-owc-cache')}`;
});

await check(
  'npm tarball second fetch served from Cache API (x-owc-cache: HIT)',
  async () => {
    await new Promise((r) => setTimeout(r, 500));
    const res = await fetch(`${BASE}/__owc/npm/${TGZ}`);
    const buf = Buffer.from(await res.arrayBuffer());
    eq(buf[0], 0x1f, 'byte 0');
    eq(res.headers.get('x-owc-cache'), 'HIT', 'x-owc-cache');
    eq(res.headers.get('access-control-allow-origin'), '*', 'ACAO on cached');
  },
  { soft: true },
);

await check('npm scoped package /__owc/npm/@types%2fnode', async () => {
  const res = await fetch(`${BASE}/__owc/npm/@types%2fnode`, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
  eq(res.status, 200, 'status');
  const j = await res.json();
  eq(j.name, '@types/node', 'name');
  return `latest=${j['dist-tags']?.latest}`;
});

await check('npm HEAD + 404 passthrough', async () => {
  const head = await fetch(`${BASE}/__owc/npm/express`, { method: 'HEAD' });
  eq(head.status, 200, 'HEAD status');
  const nf = await fetch(`${BASE}/__owc/npm/this-package-should-not-exist-owc-${Date.now()}`);
  eq(nf.status, 404, '404 status');
  assertCors(nf);
});

// --- TCP relay ----------------------------------------------------------------

await check('relay without Upgrade -> 426', async () => {
  const res = await fetch(`${BASE}/__owc/relay?host=example.com&port=80`);
  eq(res.status, 426, 'status');
});

if (BLOCK_PRIVATE) {
  await check('BLOCK_PRIVATE: proxy to private/loopback targets -> 403', async () => {
    for (const u of ['http://127.0.0.1:1/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://2130706433/']) {
      const res = await fetch(proxyUrl(u));
      eq(res.status, 403, `status for ${u}`);
    }
  });
  await check('BLOCK_PRIVATE: relay to private/loopback targets -> 403', async () => {
    for (const h of ['127.0.0.1', 'localhost', '10.0.0.1', '::1']) {
      const r = await rawRequest(`${BASE}/__owc/relay?host=${encodeURIComponent(h)}&port=22`, { headers: upgradeHeaders() });
      eq(r.status, 403, `status for ${h}`);
    }
  });
  await check(
    'BLOCK_PRIVATE: redirect to private host refused',
    async () => {
      const res = await fetch(proxyUrl('https://httpbin.org/redirect-to?url=http%3A%2F%2F127.0.0.1%2F'));
      eq(res.status, 403, 'status');
    },
    { soft: true },
  );
} else {
  await check('relay binary + text echo via local TCP server', async () => {
    const srv = await listen((sock) => sock.pipe(sock));
    try {
      const s = await openRelay(`host=127.0.0.1&port=${srv.address().port}`);
      const payload = crypto.randomBytes(200_000);
      for (let i = 0; i < payload.length; i += 50_000) s.ws.send(payload.subarray(i, i + 50_000));
      s.ws.send('text-frame\n');
      const expected = Buffer.concat([payload, Buffer.from('text-frame\n')]);
      await waitFor(s, () => received(s).length >= expected.length, 15000, 'echo');
      assert(received(s).equals(expected), 'echoed bytes differ');
      s.ws.close(1000);
      await waitFor(s, () => s.closed, 5000, 'close');
      return `${expected.length} bytes echoed`;
    } finally {
      srv.close();
    }
  });

  await check('relay: TCP EOF closes WebSocket with 1000', async () => {
    const srv = await listen((sock) => sock.end('hello-and-bye'));
    try {
      const s = await openRelay(`host=127.0.0.1&port=${srv.address().port}`);
      await waitFor(s, () => s.closed, 10000, 'close');
      eq(received(s).toString(), 'hello-and-bye', 'data');
      eq(s.closed.code, 1000, 'close code');
    } finally {
      srv.close();
    }
  });

  await check('relay: WebSocket close closes TCP socket', async () => {
    let sawClose;
    const closed = new Promise((r) => (sawClose = r));
    const srv = await listen((sock) => {
      sock.on('data', () => {});
      sock.on('close', () => sawClose());
      sock.on('error', () => {});
    });
    try {
      const s = await openRelay(`host=127.0.0.1&port=${srv.address().port}`);
      s.ws.send('x');
      await new Promise((r) => setTimeout(r, 200));
      s.ws.close(1000);
      await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('TCP socket not closed')), 5000))]);
    } finally {
      srv.close();
    }
  });

  await check('relay: connection refused -> 502 (no upgrade)', async () => {
    const srv = await listen(() => {});
    const port = srv.address().port;
    await new Promise((r) => srv.close(r)); // nothing listens on the port now
    const r = await rawRequest(`${BASE}/__owc/relay?host=127.0.0.1&port=${port}`, { headers: upgradeHeaders() });
    eq(r.status, 502, 'status');
  });
}

if (flags.has('--no-public-relay')) {
  skip('relay to example.com:80', '--no-public-relay');
  skip('relay TLS to example.com:443', '--no-public-relay');
} else {
  const httpReq = 'GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\nUser-Agent: owc-smoke\r\n\r\n';
  await check('relay raw HTTP (binary frame) to example.com:80', async () => {
    const s = await openRelay('host=example.com&port=80');
    s.ws.send(new TextEncoder().encode(httpReq));
    await waitFor(s, () => s.closed || received(s).includes('</html>'), 20000, 'response');
    const text = received(s).toString();
    assert(/^HTTP\/1\.[01] \d{3}/.test(text), `unexpected response start: ${JSON.stringify(text.slice(0, 40))}`);
    s.ws.close();
    return text.split('\r\n')[0];
  });
  await check('relay TLS (tls=1, text frame) to example.com:443', async () => {
    const s = await openRelay('host=example.com&port=443&tls=1');
    s.ws.send(httpReq);
    await waitFor(s, () => s.closed || received(s).includes('</html>'), 20000, 'response');
    const text = received(s).toString();
    assert(/^HTTP\/1\.[01] 200/.test(text), `unexpected response start: ${JSON.stringify(text.slice(0, 40))}`);
    assert(text.includes('Example Domain'), 'body');
    s.ws.close();
    return text.split('\r\n')[0];
  });
}

// ---------------------------------------------------------------------------
const failed = results.filter((r) => r.status === 'fail');
const warned = results.filter((r) => r.status === 'warn');
const passed = results.filter((r) => r.status === 'pass');
console.log(`\n${passed.length}/${results.length} passed, ${warned.length} warnings (soft checks), ${failed.length} failed`);
if (failed.length) console.log(`FAILED: ${failed.map((f) => f.name).join('; ')}`);
process.exit(failed.length ? 1 : 0);
