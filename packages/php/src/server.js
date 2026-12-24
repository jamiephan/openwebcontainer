// `php -S host:port [-t docroot] [router.php]`: PHP's built-in web server, with the container's Node
// http server in front of the CGI SAPI. Requests run one at a time, each in a fresh PHP request.
import { createPhp, writeOut, ROUTER } from './runtime.js';
import { invalidate } from './vfs.js';

const fs = require('fs');
const path = require('path');
const http = require('http');

const VERSION = process.env.OWC_PHP_VERSION;

const MIME = {
  html: 'text/html; charset=UTF-8', htm: 'text/html; charset=UTF-8', css: 'text/css; charset=UTF-8', js: 'application/javascript',
  mjs: 'application/javascript', json: 'application/json', map: 'application/json', txt: 'text/plain; charset=UTF-8', csv: 'text/csv; charset=UTF-8',
  xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/vnd.microsoft.icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf',
  zip: 'application/zip', wasm: 'application/wasm', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', ogg: 'audio/ogg', webmanifest: 'application/manifest+json',
};

const log = (message) => {
  const [day, month, date, year, time] = new Date().toString().split(' ');
  writeOut(2, Buffer.from(`[${day} ${month} ${date} ${time} ${year}] ${message}\n`));
};

const stat = (p) => {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
};

/** The file a URL path stands for, as the built-in server resolves it: `{ file, name, pathInfo }` or null. */
function resolve(root, pathname) {
  const segments = path.posix.normalize(pathname).split('/').filter(Boolean);
  for (let n = segments.length; n >= 0; n--) {
    const name = `/${segments.slice(0, n).join('/')}`;
    const pathInfo = n < segments.length ? `/${segments.slice(n).join('/')}` : '';
    const file = path.join(root, name);
    const st = stat(file);
    if (st?.isFile()) return { file, name, pathInfo };
    if (st?.isDirectory()) {
      for (const index of ['index.php', 'index.html']) {
        if (stat(path.join(file, index))?.isFile()) return { file: path.join(file, index), name: path.posix.join(name, index), pathInfo };
      }
    }
    // A missing file that looks like one (app.css) is a 404, not a request for the front controller.
    if (n === segments.length && path.extname(name)) return null;
  }
  return null;
}

function parseCgi(output) {
  const text = output.toString('latin1');
  const separator = /\r?\n\r?\n/.exec(text);
  const head = separator ? text.slice(0, separator.index) : '';
  const headers = new Map();
  let status = 200;
  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    const key = name.toLowerCase();
    if (key === 'status') status = parseInt(value, 10);
    else if (headers.has(key)) headers.get(key).values.push(value);
    else headers.set(key, { name, values: [value] });
  }
  return { status, headers, body: output.subarray(separator ? separator.index + separator[0].length : 0) };
}

/** Runs CGI requests on one module, replacing it after a crash. */
function cgiRunner(extraIni) {
  let instance;
  let input = Buffer.alloc(0);
  let output = [];
  let variables = [];
  const read = (bytes) => {
    const n = Math.min(input.length, bytes.length);
    bytes.set(input.subarray(0, n));
    input = input.subarray(n);
    return n;
  };
  const load = () => {
    instance ??= createPhp('cgi', { stdio: [read, (b) => output.push(b), (b) => b.length && writeOut(2, b)], extraIni }).then(async (php) => {
      await php.ccall('wasm_sapi_cgi_init', 'number', [], [], { async: true });
      return php;
    });
    return instance;
  };
  const run = async (env, body) => {
    try {
      const php = await load();
      const put = (k, v) => php.ccall('wasm_sapi_cgi_putenv', 'number', ['string', 'string'], [k, v]);
      // The environment is the process', so the previous request's variables have to go.
      // The SAPI finds php.ini (and with it the extensions) through the request's environment.
      env = { PHPRC: '/owc/php.ini', ...env };
      for (const k of variables) put(k, null);
      variables = Object.keys(env);
      for (const k of variables) put(k, env[k]);
      input = body;
      invalidate();
      output = [];
      await php.ccall('wasm_sapi_cgi_main', 'number', ['number', 'number'], [0, 0], { async: true });
      return parseCgi(Buffer.concat(output));
    } catch (e) {
      instance = undefined;
      log(`PHP Fatal error:  the runtime crashed: ${e?.message ?? e}`);
      return { status: 500, headers: new Map(), body: Buffer.alloc(0) };
    }
  };
  return { load, run };
}

export async function serve({ address, docroot, router, extraIni }) {
  const match = /^(\[[^\]]*\]|[^:]*):(\d+)$/.exec(address);
  if (!match) return fail(`Invalid address: ${address}`);
  const [, hostname, port] = match;
  const root = path.resolve(docroot ?? '.');
  if (!stat(root)?.isDirectory()) return fail(`Directory ${docroot} does not exist.`);
  const script = router && path.resolve(router);
  if (script && !stat(script)?.isFile()) return fail(`Router script ${router} does not exist.`);
  const cwd = process.cwd();
  const cgi = cgiRunner(extraIni);

  async function handle(req, res, body) {
    const query = req.url.indexOf('?');
    const rawPath = query < 0 ? req.url : req.url.slice(0, query);
    let pathname = rawPath;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      // Not percent-encoding: take it literally.
    }
    const remote = `${req.socket.remoteAddress ?? '127.0.0.1'}:${req.socket.remotePort ?? 0}`;
    log(`${remote} Accepted`);
    const target = resolve(root, pathname);
    const respond = (status, headers, content) => {
      headers.Connection ??= 'close';
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : content);
      log(`${remote} [${status}]: ${req.method} ${req.url}`);
      log(`${remote} Closing`);
    };

    const php = async (file, extra) => {
      const name = target?.name ?? path.posix.normalize(pathname);
      const env = {
        GATEWAY_INTERFACE: 'CGI/1.1',
        SERVER_SOFTWARE: `PHP ${VERSION} Development Server`,
        SERVER_PROTOCOL: `HTTP/${req.httpVersion}`,
        SERVER_NAME: hostname,
        SERVER_PORT: port,
        REMOTE_ADDR: remote.slice(0, remote.lastIndexOf(':')),
        REMOTE_PORT: remote.slice(remote.lastIndexOf(':') + 1),
        REQUEST_METHOD: req.method,
        REQUEST_URI: req.url,
        QUERY_STRING: query < 0 ? '' : req.url.slice(query + 1),
        DOCUMENT_ROOT: root,
        SCRIPT_NAME: name,
        SCRIPT_FILENAME: file,
        PATH_INFO: target?.pathInfo ?? '',
        REDIRECT_STATUS: '200',
        ...extra,
      };
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toUpperCase().replace(/-/g, '_');
        const value = Array.isArray(v) ? v.join(k === 'cookie' ? '; ' : ', ') : v;
        // httpoxy: a client's Proxy header must not become HTTP_PROXY.
        if (key !== 'PROXY') env[key === 'CONTENT_TYPE' || key === 'CONTENT_LENGTH' ? key : `HTTP_${key}`] = value;
      }
      if (body.length) env.CONTENT_LENGTH = String(body.length);
      return cgi.run(env, body);
    };

    const send = (r) => {
      const headers = {};
      for (const { name, values } of r.headers.values()) headers[name] = name.toLowerCase() === 'set-cookie' ? values : values.join(', ');
      respond(r.status, headers, r.body);
    };

    if (script) {
      const r = await php(ROUTER, { OWC_ROUTER: script, OWC_CWD: cwd, OWC_SCRIPT: target?.file ?? script });
      if (!r.headers.has('x-owc-static')) return send(r);
    }
    if (!target) {
      const escaped = pathname.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      return respond(404, { 'Content-Type': MIME.html }, `<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>The requested resource ${escaped} was not found on this server.</p></body></html>`);
    }
    if (/\.php$/i.test(target.file)) return send(await php(target.file));
    const content = fs.readFileSync(target.file);
    const type = MIME[path.extname(target.file).slice(1).toLowerCase()];
    respond(200, { ...(type && { 'Content-Type': type }), 'Content-Length': content.length }, content);
  }

  let queue = Promise.resolve();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      queue = queue
        .then(() => handle(req, res, Buffer.concat(chunks)))
        .catch((e) => {
          log(`Request failed: ${e?.stack ?? e}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
    });
  });
  server.on('error', (e) => fail(`Failed to listen on ${address} (reason: ${e.code === 'EADDRINUSE' ? 'Address already in use' : e.message})`));
  // Load PHP before announcing the port, so that the first request is served at once.
  queue = cgi.load();
  await queue;
  server.listen(Number(port), hostname === 'localhost' ? undefined : hostname.replace(/^\[|\]$/g, ''), () => log(`PHP ${VERSION} Development Server (http://${address}) started`));
}

function fail(message) {
  log(message);
  process.exit(1);
}
