# owc-proxy

Edge companion for OpenWebContainer: a Cloudflare Worker written in Rust
([workers-rs](https://github.com/cloudflare/workers-rs), `worker` 0.9). The
in-browser runtime is cross-origin isolated (COOP/COEP), so it cannot open raw
TCP sockets or read CORS-blocked HTTP responses. This worker fills the gap,
and it also serves the browser app's static files from `dist/web`.

This is a standalone cargo project. The repo root workspace excludes it, and
its `Cargo.toml` has its own empty `[workspace]` table.

```
src/logic.rs        pure logic (URL validation, host policy, header filtering) + unit tests
src/worker_impl.rs  Workers runtime glue (wasm32 only)
wrangler.toml       worker + static assets + [vars]
test/smoke.mjs      end-to-end smoke tests (node 22, no deps)
```

## Endpoints

All worker responses include `cross-origin-resource-policy: cross-origin`.
Proxy and npm responses also include `access-control-allow-origin: *`,
`access-control-expose-headers: *` and `timing-allow-origin: *`. Errors are
JSON: `{"ok":false,"error":"..."}`.

### `GET /__owc/health`

Returns `{"ok":true,"name":"owc-proxy","version":"<crate version>","relay":true}`. The
browser client auto-detects the proxy by requesting this URL on the page origin.

### `ANY /__owc/proxy?url=<urlencoded absolute http(s) URL>[&redirect=manual]`

A CORS proxy. It forwards the method, body and headers to the URL.

* **Request headers that are dropped:** `host`, `origin`, `referer`,
  `cookie`, `cf-*`, `x-forwarded-*`, `x-real-ip`, `true-client-ip`,
  `forwarded`, `via`, `sec-*`, `content-length`, `accept-encoding` (the
  runtime manages these last two), `x-owc-*`, and hop-by-hop headers
  (`connection`, `keep-alive`, `transfer-encoding`, `upgrade`, `te`,
  `trailer`, `proxy-*`).
* **Cookies:** send `x-owc-cookie: a=1; b=2` and it is forwarded as `cookie`.
  The browser's own cookies for the proxy origin are never forwarded.
* **Redirects:** followed on the server, up to 20 hops, using fetch rules
  (303 becomes GET; a POST after 301/302 becomes GET; 307/308 keep the method
  and body). The access policy is checked again on every hop.
  `authorization` and `cookie` are dropped when a redirect changes origin.
  With `&redirect=manual`, the 3xx response is returned as-is. Node's `http`
  module needs this, because it does not follow redirects.
* **Response headers added:**
  * `x-owc-final-url`: the final URL after redirects.
  * `x-owc-status`: the upstream status.
  * `x-owc-set-cookie`: one value per upstream `Set-Cookie`, collected from
    every redirect hop. When read with `headers.get()`, these values are
    joined with `, `, so split them with a cookie-aware splitter.
  * `x-owc-content-encoding`: present when the runtime decoded the body.
* **Response headers removed:** `set-cookie`, `content-security-policy*`,
  `x-frame-options`, `strict-transport-security`, upstream
  `access-control-*`, `cross-origin-*` and `timing-allow-origin`, and
  hop-by-hop headers. `content-encoding` and `content-length` are also
  removed when the runtime decoded the body (gzip/br/deflate).
* **Transport compression:** the Workers runtime (and `wrangler dev`) may
  compress the response again to match the client's `accept-encoding`.
  Browsers decode this transparently. In-browser code should therefore
  **ignore `content-encoding` and `content-length` on proxy responses** and
  use `x-owc-content-encoding` if it needs the original encoding.
* **Preflight:** `OPTIONS` returns 204 with `access-control-allow-origin: *`,
  `access-control-allow-methods: GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS`,
  `access-control-allow-headers` (echoes `access-control-request-headers`,
  otherwise `*`) and `access-control-max-age: 86400`.
* **Errors:** a missing or invalid `url`, or a non-http(s) scheme, returns
  400. A URL with userinfo returns 400. A blocked destination returns 403. An
  upstream network failure returns 502.
* **Methods:** the request body is buffered so it can be replayed on 307/308
  redirects. Any method name is passed through.

### `GET|HEAD /__owc/npm/<path...>`

A mirror of `${NPM_REGISTRY}/<path>?<query>`. The path is passed through
exactly, so both `@scope%2fname` and `@scope/name` work.

* **Forwarded request headers:** `accept` (for example
  `application/vnd.npm.install-v1+json` for abbreviated metadata),
  `authorization`, `if-none-match`, `if-modified-since`, `npm-command` and
  `user-agent`.
* **Body:** the JSON is not rewritten. `dist.tarball` URLs still point at the
  upstream registry, so clients that want tarballs to go through the mirror
  must rewrite them.
* **Caching:** uses the Cloudflare Cache API (`caches.default`). Only `GET`
  requests without `authorization` are cached, and only 200 responses.
  * Tarballs (`*.tgz`) are cached as `public, max-age=31536000, immutable`.
  * Metadata is cached as `public, max-age=300`. Abbreviated and full
    documents are cached separately, and metadata responses carry
    `vary: accept`.
  * `x-owc-cache: HIT|MISS` reports whether the response came from the cache.
  * The Cache API does nothing on `*.workers.dev` hostnames. Use a custom
    domain or route to get caching.
* **Methods:** anything other than GET/HEAD returns 405.

### `GET /__owc/relay?host=<h>&port=<p>&tls=0|1` (WebSocket)

Relays a TCP connection over a WebSocket, using Cloudflare's `connect()`
sockets API.

* **Connection setup:** the worker opens the TCP connection (with TLS when
  `tls=1`) and waits for it to be established *before* it accepts the
  upgrade. So when the WebSocket opens, the TCP connection is up.
  * If the connection fails, the response is 502 JSON and the WebSocket
    never opens.
  * A request without `Upgrade: websocket` gets 426.
  * If `RELAY_ENABLED=false`, the response is 403.
* **Data:**
  * Binary WebSocket messages are written to the socket as-is.
  * Text messages are written as their UTF-8 bytes.
  * Data read from the socket is sent as binary messages.
* **Closing:**
  * TCP EOF closes the WebSocket with 1000.
  * A TCP error closes the WebSocket with 1011 (the reason carries the
    error).
  * Closing the WebSocket closes the socket.
* **Platform limits:** Cloudflare blocks outbound connections to port 25,
  and to Cloudflare's own IP ranges (for those, use `fetch` through the
  proxy). Sockets count toward the per-request connection limits.

### Static assets

`[assets] directory = "../../dist/web"`. The main build writes the app there,
including a `_headers` file that sets COOP `same-origin`, COEP `require-corp`
and CORP `same-origin`. `run_worker_first = ["/__owc/*"]` makes `/__owc/*`
always run the worker. Any other path is served from assets first, and a
miss falls through to the worker, which returns 404 JSON. The directory must
exist for `wrangler dev` and `wrangler deploy` to work.

## Configuration (`[vars]`)

| var | default | meaning |
| --- | --- | --- |
| `ALLOWED_HOSTS` | `""` | Comma-separated destination allow-list for `/__owc/proxy` (including every redirect hop) and `/__owc/relay`. Entries can be an exact host (`example.com`), a wildcard (`*.example.com`, which matches subdomains but not the apex), or `*`. Matching ignores case and a trailing dot. **Empty means every host is allowed.** It does not apply to the npm mirror, whose upstream is fixed by `NPM_REGISTRY`. |
| `BLOCK_PRIVATE` | `"true"` | Rejects with 403: `localhost`, `*.localhost`, and IP literals in 0/8, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, 224/4 and above, `::`, `::1`, fc00::/7, fe80::/10, ff00::/8, and IPv4-mapped forms of these. WHATWG host parsing normalises tricks like `http://2130706433/` and `0x7f.1`. This check wins even over an `ALLOWED_HOSTS` match. |
| `RELAY_ENABLED` | `"true"` | Set to `"false"` to disable `/__owc/relay`, which then returns 403. `health.relay` reports the setting. |
| `NPM_REGISTRY` | `https://registry.npmjs.org` | Upstream for `/__owc/npm/*`. It may include a path prefix. |

Booleans accept `true/false/1/0/yes/no/on/off`.

You can override these in `wrangler.toml` environments, on the command line
with `wrangler dev --var KEY:VALUE`, or locally in `.dev.vars` (gitignored;
see `.dev.vars.example`, which sets `BLOCK_PRIVATE=false` for local relay
testing).

## Build, run, test

Requirements: Rust with the `wasm32-unknown-unknown` target, wrangler v4 and
`worker-build` (matching the `worker` crate's minor version, 0.9). The
`[build] command` in `wrangler.toml` (`scripts/worker-build.mjs`) installs
`worker-build` with cargo if it is missing. Run `npm run build` at the repo
root first, so that `dist/web` exists.

```sh
cd crates/owc-proxy
cargo test                            # native unit tests (pure logic only)
cargo build --target wasm32-unknown-unknown --release   # typecheck the worker
worker-build --release                # produces build/worker/shim.mjs (wrangler runs this)

cp .dev.vars.example .dev.vars        # BLOCK_PRIVATE=false for local relay tests
wrangler dev --ip 127.0.0.1 --port 8799
node test/smoke.mjs http://127.0.0.1:8799

# check that private targets are blocked:
wrangler dev --ip 127.0.0.1 --port 8799 --var BLOCK_PRIVATE:true
node test/smoke.mjs http://127.0.0.1:8799 --block-private
```

`smoke.mjs` flags: `--block-private`, `--no-public-relay`, `--no-static`. The
checks need internet access (example.com, httpbin.org, github.com,
registry.npmjs.org). Checks that depend on third-party behaviour or the Cache
API are "soft": they print WARN and do not fail the run.

Local `wrangler dev` (workerd) runs every feature, including `connect()` to
`127.0.0.1`. That only works because `.dev.vars` turns `BLOCK_PRIVATE` off;
in production Cloudflare cannot reach your private network anyway.

### Building worker-build without a system C compiler

`cargo install worker-build` compiles openssl-sys, ring and zstd-sys. In a
toolchain that has only a zig `cc` shim, you need three things:

* a cc wrapper that drops cc-rs's `--target=<rust-triple>` argument
* an `ar` that runs `zig ar`
* OpenSSL headers. You can extract `libssl-dev` with `dpkg -x` and point
  `OPENSSL_INCLUDE_DIR` and `OPENSSL_LIB_DIR` at it, then link dynamically
  against the system `libssl.so.3`.

## Deploy

```sh
npm ci && npm run build                                  # at the repo root: builds dist/web
cd crates/owc-proxy
wrangler deploy --dry-run --outdir /tmp/owc-proxy-dry   # verify the bundle
wrangler deploy                                          # needs `wrangler login`; set ALLOWED_HOSTS first
wrangler deploy --env demo                               # the locked-down public demo config
```

This deploys the static site and the proxy on one origin. To use only the proxy
from a site on another origin, point the client at it with
`WebContainer.boot({ proxyUrl: 'https://<worker>.workers.dev/__owc' })`. CORS
and CORP headers are already set for cross-origin use. `dist/web` must still
exist (see [Static assets](#static-assets)).

The repository's CI deploys `--env demo` from `main`, and Cloudflare preview
versions (`pr-<number>` alias) for pull requests. The *Release* workflow
deploys the top-level `owc-proxy` worker from tagged releases.

## Security notes

* **An open proxy is abusable.** With the defaults (`ALLOWED_HOSTS` empty),
  anyone can use your worker to fetch arbitrary URLs and open arbitrary TCP
  connections from Cloudflare IPs. That can mean spam, scanning, credential
  stuffing or ToS problems, and it costs your request quota. **In
  production, set `ALLOWED_HOSTS`** to what your users actually need (for
  example `registry.npmjs.org,*.githubusercontent.com,api.github.com`).
  Consider `RELAY_ENABLED=false` unless you need raw TCP, and add Cloudflare
  rate limiting or WAF rules, or an auth check, in front of the worker.
* `BLOCK_PRIVATE` works on hostnames and IP literals only. Workers cannot
  resolve DNS up front, so a public name that resolves to a private address
  is not caught here. Cloudflare's network does not route to private ranges
  anyway, so this mainly matters when self-hosting workerd.
* The proxy never forwards the caller's cookies for the proxy origin, and it
  never sets cookies on the proxy origin (`set-cookie` is rewritten to
  `x-owc-set-cookie`). Credentials only travel when the client sends them
  explicitly (`x-owc-cookie`, `authorization`).
* Responses carry `access-control-allow-origin: *`. Do not put anything
  behind this worker that relies on the caller's ambient credentials.
