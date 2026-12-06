//! Cloudflare Workers runtime glue (wasm32 only).

use std::collections::HashMap;

use futures_util::future::{select, Either};
use futures_util::{pin_mut, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use wasm_bindgen::{JsCast, JsValue};
use worker::{
    event, Cache, Context, Env, Headers, Request, Response, ResponseBody, Result, SecureTransport, Socket, Url,
    WebSocket, WebSocketPair, WebsocketEvent,
};

use crate::logic::{self, HostPolicy, Reject};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

struct Config {
    policy: HostPolicy,
    relay_enabled: bool,
    npm_registry: String,
}

fn var(env: &Env, key: &str) -> Option<String> {
    env.var(key).ok().map(|v| v.to_string())
}

impl Config {
    fn from_env(env: &Env) -> Self {
        let block_private = logic::parse_bool(var(env, "BLOCK_PRIVATE").as_deref(), true);
        let policy = HostPolicy::new(var(env, "ALLOWED_HOSTS").as_deref(), block_private);
        Config {
            policy,
            relay_enabled: logic::parse_bool(var(env, "RELAY_ENABLED").as_deref(), true),
            npm_registry: var(env, "NPM_REGISTRY")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| logic::DEFAULT_NPM_REGISTRY.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

fn add_cors(headers: &Headers) -> Result<()> {
    for (k, v) in logic::CORS_HEADERS {
        headers.set(k, v)?;
    }
    Ok(())
}

fn json_response(status: u16, body: String) -> Result<Response> {
    let headers = Headers::new();
    headers.set("content-type", "application/json; charset=utf-8")?;
    headers.set("cache-control", "no-store")?;
    add_cors(&headers)?;
    Ok(Response::builder().with_status(status).with_headers(headers).fixed(body.into_bytes()))
}

fn reject(r: Reject) -> Result<Response> {
    json_response(r.status, logic::error_json(&r.message))
}

fn preflight(req: &Request) -> Result<Response> {
    let headers = Headers::new();
    add_cors(&headers)?;
    headers.set("access-control-allow-methods", logic::ALLOW_METHODS)?;
    let requested = req.headers().get("access-control-request-headers")?;
    headers.set("access-control-allow-headers", &logic::preflight_allow_headers(requested.as_deref()))?;
    headers.set("access-control-max-age", "86400")?;
    Ok(Response::builder().with_status(204).with_headers(headers).empty())
}

fn query_map(url: &Url) -> HashMap<String, String> {
    url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

/// Statuses that must not carry a body in a `Response` constructor.
fn null_body_status(status: u16) -> bool {
    matches!(status, 101 | 204 | 205 | 304)
}

/// The Workers runtime transparently decodes these encodings on fetch().
fn runtime_decodes(encoding: Option<&str>) -> bool {
    matches!(encoding.map(|e| e.trim().to_ascii_lowercase()).as_deref(), Some("gzip" | "x-gzip" | "br" | "deflate"))
}

/// Raw fetch with an arbitrary method and manual redirect handling.
async fn raw_fetch(
    url: &str,
    method: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> std::result::Result<Response, String> {
    let js_headers = web_sys::Headers::new().map_err(js_err)?;
    for (k, v) in headers {
        // Silently skip headers the runtime refuses (e.g. invalid values).
        let _ = js_headers.append(k, v);
    }
    let init = web_sys::RequestInit::new();
    init.set_method(method);
    init.set_headers(&js_headers);
    init.set_redirect(web_sys::RequestRedirect::Manual);
    if let Some(b) = body {
        let arr = js_sys::Uint8Array::from(b);
        init.set_body(&arr);
    }
    let req = web_sys::Request::new_with_str_and_init(url, &init).map_err(js_err)?;
    let global: web_sys::WorkerGlobalScope = js_sys::global().unchecked_into();
    let resp = wasm_bindgen_futures::JsFuture::from(global.fetch_with_request(&req)).await.map_err(js_err)?;
    let resp: web_sys::Response = resp.dyn_into().map_err(js_err)?;
    Ok(resp.into())
}

fn js_err(v: JsValue) -> String {
    if let Some(e) = v.dyn_ref::<js_sys::Error>() {
        return String::from(e.message());
    }
    v.as_string().unwrap_or_else(|| format!("{v:?}"))
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[event(fetch)]
async fn fetch(req: Request, env: Env, ctx: Context) -> Result<Response> {
    let cfg = Config::from_env(&env);
    let url = req.url()?;
    let path = url.path().to_string();
    let method = req.inner().method().to_ascii_uppercase();

    if path.starts_with("/__owc/") && method == "OPTIONS" && path != "/__owc/relay" {
        return preflight(&req);
    }

    let result = match path.as_str() {
        "/__owc/health" => json_response(200, logic::health_json(cfg.relay_enabled)),
        "/__owc/proxy" => handle_proxy(req, &url, &method, &cfg).await,
        "/__owc/relay" => handle_relay(&req, &url, &cfg).await,
        p if p.starts_with("/__owc/npm/") => handle_npm(&req, &url, &method, &cfg, &ctx).await,
        _ => json_response(404, logic::error_json(&format!("not found: {path}"))),
    };
    match result {
        Ok(r) => Ok(r),
        Err(e) => json_response(500, logic::error_json(&format!("internal error: {e}"))),
    }
}

// ---------------------------------------------------------------------------
// HTTP CORS proxy
// ---------------------------------------------------------------------------

async fn handle_proxy(mut req: Request, url: &Url, method: &str, cfg: &Config) -> Result<Response> {
    let q = query_map(url);
    let mut current = match logic::parse_target_url(q.get("url").map(String::as_str)) {
        Ok(u) => u,
        Err(r) => return reject(r),
    };
    if let Err(r) = logic::check_url(&cfg.policy, &current) {
        return reject(r);
    }
    let follow = q.get("redirect").map(String::as_str) != Some("manual");

    let incoming: Vec<(String, String)> = req.headers().entries().collect();
    let mut headers = logic::filter_request_headers(incoming.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    let mut method = method.to_string();
    let mut body: Option<Vec<u8>> =
        if method == "GET" || method == "HEAD" { None } else { Some(req.bytes().await.unwrap_or_default()) };

    let mut set_cookies: Vec<String> = Vec::new();
    let mut hops = 0usize;
    loop {
        let resp = match raw_fetch(current.as_str(), &method, &headers, body.as_deref()).await {
            Ok(r) => r,
            Err(e) => {
                return json_response(502, logic::error_json(&format!("upstream fetch to {current} failed: {e}")))
            }
        };
        set_cookies.extend(resp.headers().get_all("set-cookie").unwrap_or_default());
        let status = resp.status_code();
        if follow && logic::is_redirect_status(status) {
            if let Some(location) = resp.headers().get("location")? {
                hops += 1;
                if hops > logic::MAX_REDIRECTS {
                    return json_response(502, logic::error_json("too many redirects"));
                }
                let next = match logic::resolve_location(&current, &location) {
                    Ok(n) => n,
                    Err(r) => return reject(r),
                };
                if let Err(r) = logic::check_url(&cfg.policy, &next) {
                    return reject(Reject {
                        status: r.status,
                        message: format!("redirect to {next} refused: {}", r.message),
                    });
                }
                let (next_method, keep_body) = logic::redirect_method(status, &method);
                if !keep_body {
                    body = None;
                    headers.retain(|(k, _)| !k.starts_with("content-"));
                }
                if !logic::same_origin(&current, &next) {
                    headers.retain(|(k, _)| k != "authorization" && k != "cookie");
                }
                method = next_method;
                current = next;
                continue;
            }
        }
        return proxy_response(resp, &current, &set_cookies);
    }
}

fn proxy_response(resp: Response, final_url: &Url, set_cookies: &[String]) -> Result<Response> {
    let status = resp.status_code();
    let encoding = resp.headers().get("content-encoding")?;
    let decoded = runtime_decodes(encoding.as_deref());
    let out = Headers::new();
    for (k, v) in resp.headers().entries() {
        if logic::keep_response_header(&k, decoded) {
            out.append(&k, &v)?;
        }
    }
    for c in set_cookies {
        out.append("x-owc-set-cookie", c)?;
    }
    if decoded {
        if let Some(e) = encoding {
            out.set("x-owc-content-encoding", &e)?;
        }
    }
    out.set("x-owc-final-url", final_url.as_str())?;
    out.set("x-owc-status", &status.to_string())?;
    add_cors(&out)?;
    let (_, body) = resp.into_parts();
    let builder = Response::builder().with_status(status).with_headers(out);
    Ok(if null_body_status(status) { builder.empty() } else { builder.body(body) })
}

// ---------------------------------------------------------------------------
// npm registry mirror
// ---------------------------------------------------------------------------

async fn handle_npm(req: &Request, url: &Url, method: &str, cfg: &Config, ctx: &Context) -> Result<Response> {
    if method != "GET" && method != "HEAD" {
        return json_response(405, logic::error_json("npm mirror is read-only (GET/HEAD)"));
    }
    let path = url.path();
    let rest = &path["/__owc/npm/".len()..];
    let upstream = match logic::npm_upstream_url(&cfg.npm_registry, rest, url.query()) {
        Ok(u) => u,
        Err(r) => return reject(r),
    };
    let tarball = logic::is_tarball_path(path);
    let accept = req.headers().get("accept")?;
    let authorization = req.headers().get("authorization")?;
    let cacheable = method == "GET" && authorization.is_none();
    let variant = if tarball { "tgz" } else { logic::npm_accept_variant(accept.as_deref()) };
    let cache_key = format!(
        "{}://{}/__owc/npm-cache/{variant}/{rest}{}",
        url.scheme(),
        url.host_str().unwrap_or("owc-proxy"),
        url.query().map(|q| format!("?{q}")).unwrap_or_default()
    );

    // Metadata (JSON) goes out in an encoding the client accepts. Tarballs are gzip data already.
    let encoding =
        (!tarball).then(|| logic::pick_encoding(req.headers().get("accept-encoding").ok().flatten().as_deref()));
    let cache = Cache::default();
    if cacheable {
        if let Ok(Some(hit)) = cache.get(cache_key.as_str(), false).await {
            return compress(rebuild(hit, "HIT")?, encoding);
        }
    }

    let mut fwd: Vec<(String, String)> = Vec::new();
    for name in ["accept", "authorization", "if-none-match", "if-modified-since", "npm-command", "user-agent"] {
        if let Some(v) = req.headers().get(name)? {
            fwd.push((name.to_string(), v));
        }
    }
    let resp = match raw_fetch_follow(&upstream, method, &fwd).await {
        Ok(r) => r,
        Err(e) => return json_response(502, logic::error_json(&format!("registry fetch failed: {e}"))),
    };
    let status = resp.status_code();
    let decoded = runtime_decodes(resp.headers().get("content-encoding")?.as_deref());
    let out = Headers::new();
    for (k, v) in resp.headers().entries() {
        // Keep content-encoding: the runtime re-compresses on the way out,
        // but the upstream content-length no longer matches the decoded body.
        if logic::keep_response_header(&k, false) && !(decoded && k == "content-length") {
            out.append(&k, &v)?;
        }
    }
    if status == 200 {
        out.set("cache-control", if tarball { logic::TARBALL_CACHE_CONTROL } else { logic::METADATA_CACHE_CONTROL })?;
    }
    if !tarball {
        out.set("vary", "accept")?;
    }
    add_cors(&out)?;
    out.set("x-owc-cache", "MISS")?;
    let (_, body) = resp.into_parts();
    let builder = Response::builder().with_status(status).with_headers(out);
    let mut response = if null_body_status(status) { builder.empty() } else { builder.body(body) };

    if cacheable && status == 200 {
        if let Ok(copy) = response.cloned() {
            ctx.wait_until(async move {
                let _ = Cache::default().put(cache_key, copy).await;
            });
        }
    }
    compress(response, encoding)
}

/// Set the Content-Encoding of a metadata response (`encoding`: None = not metadata, leave as
/// is; Some(None) = identity). The body a worker sees is always decoded and the runtime encodes
/// it on the way out per this header, so it must follow the client's Accept-Encoding, not the
/// upstream's (the registry answers the runtime's `br`, which cached copies keep).
fn compress(mut resp: Response, encoding: Option<Option<&str>>) -> Result<Response> {
    let Some(encoding) = encoding else { return Ok(resp) };
    let empty = null_body_status(resp.status_code());
    let headers = resp.headers_mut();
    headers.append("vary", "accept-encoding")?;
    if !empty {
        headers.delete("content-length")?;
        match encoding {
            Some(e) => headers.set("content-encoding", e)?,
            None => headers.delete("content-encoding")?,
        }
    }
    Ok(resp)
}

/// Fetch following redirects (npm registry may redirect tarballs to a CDN).
async fn raw_fetch_follow(
    url: &str,
    method: &str,
    headers: &[(String, String)],
) -> std::result::Result<Response, String> {
    let mut current = Url::parse(url).map_err(|e| e.to_string())?;
    for _ in 0..=logic::MAX_REDIRECTS {
        let resp = raw_fetch(current.as_str(), method, headers, None).await?;
        if logic::is_redirect_status(resp.status_code()) {
            if let Ok(Some(loc)) = resp.headers().get("location") {
                current = logic::resolve_location(&current, &loc).map_err(|r| r.message)?;
                continue;
            }
        }
        return Ok(resp);
    }
    Err("too many redirects".into())
}

/// Copy a (possibly immutable-headers) cached response into a fresh one.
fn rebuild(resp: Response, cache_state: &str) -> Result<Response> {
    let status = resp.status_code();
    let out = Headers::new();
    for (k, v) in resp.headers().entries() {
        out.append(&k, &v)?;
    }
    add_cors(&out)?;
    out.set("x-owc-cache", cache_state)?;
    let (_, body) = resp.into_parts();
    let builder = Response::builder().with_status(status).with_headers(out);
    Ok(match body {
        ResponseBody::Empty => builder.empty(),
        b => builder.body(b),
    })
}

// ---------------------------------------------------------------------------
// TCP relay over WebSocket
// ---------------------------------------------------------------------------

async fn handle_relay(req: &Request, url: &Url, cfg: &Config) -> Result<Response> {
    if !cfg.relay_enabled {
        return json_response(403, logic::error_json("TCP relay is disabled (RELAY_ENABLED=false)"));
    }
    let upgrade = req.headers().get("upgrade")?.unwrap_or_default();
    if !upgrade.eq_ignore_ascii_case("websocket") {
        let r = json_response(426, logic::error_json("expected 'Upgrade: websocket'"))?;
        r.headers().set("upgrade", "websocket")?;
        return Ok(r);
    }
    let q = query_map(url);
    let target = match logic::parse_relay_target(
        &cfg.policy,
        q.get("host").map(String::as_str),
        q.get("port").map(String::as_str),
        q.get("tls").map(String::as_str),
    ) {
        Ok(t) => t,
        Err(r) => return reject(r),
    };

    let transport = if target.tls { SecureTransport::On } else { SecureTransport::Off };
    let socket = match Socket::builder().secure_transport(transport).connect(target.host.clone(), target.port) {
        Ok(s) => s,
        Err(e) => return json_response(502, logic::error_json(&format!("connect failed: {e}"))),
    };
    // Resolve the TCP handshake before upgrading, so that "WebSocket open"
    // means "TCP connected" for the client.
    if let Err(e) = socket.opened().await {
        return json_response(
            502,
            logic::error_json(&format!("connect to {}:{} failed: {e}", target.host, target.port)),
        );
    }

    let pair = WebSocketPair::new()?;
    let server = pair.server;
    // The standard binaryType default in Workers is "blob"; ask for ArrayBuffers.
    AsRef::<web_sys::WebSocket>::as_ref(&server).set_binary_type(web_sys::BinaryType::Arraybuffer);
    server.accept()?;
    wasm_bindgen_futures::spawn_local(pipe(server, socket));
    Response::from_websocket(pair.client)
}

enum End {
    TcpEof,
    TcpError(String),
    WsClosed,
    WsError(String),
}

/// Payload of a WebSocket message: text frames as UTF-8, binary frames as-is
/// (ArrayBuffer, or Blob if the runtime's binaryType default is "blob").
async fn message_bytes(ev: &web_sys::MessageEvent) -> std::result::Result<Vec<u8>, String> {
    let data = ev.data();
    if let Some(s) = data.as_string() {
        return Ok(s.into_bytes());
    }
    if let Some(blob) = data.dyn_ref::<web_sys::Blob>() {
        let buf = wasm_bindgen_futures::JsFuture::from(blob.array_buffer()).await.map_err(js_err)?;
        return Ok(js_sys::Uint8Array::new(&buf).to_vec());
    }
    if data.is_instance_of::<js_sys::ArrayBuffer>() || js_sys::ArrayBuffer::is_view(&data) {
        return Ok(js_sys::Uint8Array::new(&data).to_vec());
    }
    Err("unsupported websocket message type".into())
}

async fn pipe(ws: WebSocket, socket: Socket) {
    let (mut rd, mut wr) = tokio::io::split(socket);
    let end = match ws.events() {
        Err(e) => End::WsError(e.to_string()),
        Ok(mut events) => {
            let ws_ref = &ws;
            let upstream = async {
                while let Some(ev) = events.next().await {
                    match ev {
                        Ok(WebsocketEvent::Message(m)) => {
                            let data = match message_bytes(m.as_ref()).await {
                                Ok(d) => d,
                                Err(e) => return End::WsError(e),
                            };
                            if data.is_empty() {
                                continue;
                            }
                            if let Err(e) = wr.write_all(&data).await {
                                return End::TcpError(e.to_string());
                            }
                        }
                        Ok(WebsocketEvent::Close(_)) => return End::WsClosed,
                        Err(e) => return End::WsError(e.to_string()),
                    }
                }
                End::WsClosed
            };
            let downstream = async {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match rd.read(&mut buf).await {
                        Ok(0) => return End::TcpEof,
                        Ok(n) => {
                            if let Err(e) = ws_ref.send_with_bytes(&buf[..n]) {
                                return End::WsError(e.to_string());
                            }
                        }
                        Err(e) => return End::TcpError(e.to_string()),
                    }
                }
            };
            pin_mut!(upstream, downstream);
            match select(upstream, downstream).await {
                Either::Left((end, _)) | Either::Right((end, _)) => end,
            }
        }
    };
    let (code, reason) = match end {
        End::TcpEof | End::WsClosed => (1000u16, String::from("closed")),
        End::TcpError(e) => (1011, format!("tcp error: {e}")),
        End::WsError(e) => (1011, format!("websocket error: {e}")),
    };
    // May fail if the peer already completed the close handshake; ignore.
    let _ = ws.close(Some(code), Some(logic::truncate_close_reason(&reason)));
    let mut socket = rd.unsplit(wr);
    let _ = socket.close().await;
}
