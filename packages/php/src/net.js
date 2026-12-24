// PHP's http:// and https:// stream wrappers (from the vrzno extension in the build) call fetch().
// This is that fetch: the outside world goes through owc:host's synchronous HTTP, and localhost goes
// to the container's own virtual network.
import { direct, prefetched } from './prefetch.js';

const host = require('owc:host');

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/;
const enc = new TextEncoder();
const latin1 = (bytes) => Buffer.from(bytes).toString('latin1');

function dechunk(body) {
  const parts = [];
  for (let at = 0; at < body.length; ) {
    const eol = body.indexOf('\r\n', at);
    const size = parseInt(latin1(body.subarray(at, eol)), 16);
    if (eol < 0 || !size) break;
    parts.push(body.subarray(eol + 2, eol + 2 + size));
    at = eol + 4 + size;
  }
  return Buffer.concat(parts);
}

function loopback(url, { method = 'GET', headers = {}, body }) {
  const port = Number(url.port || 80);
  const socket = host.net.connect(port);
  try {
    const all = { Host: url.host, ...headers, Connection: 'close' };
    if (body) all['Content-Length'] = body.length;
    const head = `${method} ${url.pathname}${url.search} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
    host.net.send(socket, Buffer.concat([Buffer.from(head), Buffer.from(body ?? [])]));
    const chunks = [];
    for (;;) {
      const chunk = host.net.recv(socket, 65536, 30000);
      // A script requesting the single-threaded server that is running it would wait forever.
      if (chunk === null) throw new Error(`request to ${url.href} timed out`);
      if (!chunk.length) break;
      chunks.push(chunk);
    }
    const response = Buffer.concat(chunks);
    const end = response.indexOf('\r\n\r\n');
    const [status, ...lines] = latin1(response.subarray(0, end)).split('\r\n');
    const found = lines.map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]);
    const chunked = found.some(([k, v]) => /^transfer-encoding$/i.test(k) && /chunked/i.test(v));
    const content = response.subarray(end + 4);
    return { status: Number(status.split(' ')[1]), statusText: status.split(' ').slice(2).join(' '), headers: found, body: chunked ? dechunk(content) : content };
  } finally {
    host.net.close(socket);
  }
}

/** The parts of a fetch Response that vrzno reads. A real one would hide Set-Cookie from PHP. */
export async function httpFetch(input, init = {}) {
  last = null;
  const ahead = (init.method || 'GET') === 'GET' && (await prefetched(String(input)));
  if (ahead) return response(ahead.status, ahead.statusText, ahead.headers, new Uint8Array(ahead.bytes));
  // With a token the API is the way in (private repositories).
  const authorized = Object.keys(init.headers ?? {}).some((k) => /^authorization$/i.test(k));
  let url = new URL(authorized ? String(input) : direct(String(input)));
  const body = typeof init.body === 'string' ? enc.encode(init.body) : init.body;
  const options = { method: init.method || 'GET', headers: { ...init.headers }, body };
  let r;
  // fetch() follows redirects by itself; the loopback client has to be told to.
  for (let redirects = 0; ; redirects++) {
    if (!LOOPBACK.test(url.hostname)) {
      r = host.fetchSync(url.href, options);
      break;
    }
    r = loopback(url, options);
    const location = r.headers.find(([k]) => /^location$/i.test(k));
    if (!location || r.status < 300 || r.status >= 400 || redirects === 20 || !['GET', 'HEAD'].includes(options.method)) break;
    url = new URL(location[1], url);
  }
  return response(r.status, r.statusText, r.headers, r.body.slice());
}

// The built-in http_get_last_response_headers() knows nothing of this wrapper; see prelude.php.
let last = null;
export const headerBridge = {
  owcLastHeaders: () => JSON.stringify(last),
  owcClearHeaders: () => void (last = null),
};

function response(status, statusText, all, bytes) {
  // The body arrives already decoded; leaving these would make PHP code (Composer) decode it again.
  const headers = all.filter(([k]) => !/^(content-encoding|content-length|transfer-encoding)$/i.test(k));
  last = [`HTTP/1.1 ${status} ${statusText}`, ...headers.map(([k, v]) => `${k}: ${v}`)];
  return { status, statusText, headers: { entries: () => headers }, arrayBuffer: async () => bytes.buffer };
}
