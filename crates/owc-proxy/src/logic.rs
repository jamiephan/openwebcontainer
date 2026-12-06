//! Pure, runtime-independent logic for the owc-proxy worker.
//!
//! Nothing in this module depends on the `worker` crate, so it is compiled and
//! unit-tested natively with a plain `cargo test`.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use url::{Host, Url};

pub const NAME: &str = "owc-proxy";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmjs.org";
pub const MAX_REDIRECTS: usize = 20;

pub const ALLOW_METHODS: &str = "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS";

/// Headers added to every response produced by the proxy / npm mirror.
pub const CORS_HEADERS: &[(&str, &str)] = &[
    ("access-control-allow-origin", "*"),
    ("access-control-expose-headers", "*"),
    ("cross-origin-resource-policy", "cross-origin"),
    ("timing-allow-origin", "*"),
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// A request that the proxy refuses to serve, with the HTTP status to use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reject {
    pub status: u16,
    pub message: String,
}

impl Reject {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Reject { status: 400, message: msg.into() }
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Reject { status: 403, message: msg.into() }
    }
}

impl fmt::Display for Reject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.status)
    }
}

/// JSON error body: `{"ok":false,"error":"..."}`.
pub fn error_json(message: &str) -> String {
    serde_json::json!({ "ok": false, "error": message }).to_string()
}

pub fn health_json(relay_enabled: bool) -> String {
    serde_json::json!({
        "ok": true,
        "name": NAME,
        "version": VERSION,
        "relay": relay_enabled,
    })
    .to_string()
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/// Parse a boolean-ish env var. Unknown / empty values yield `default`.
pub fn parse_bool(value: Option<&str>, default: bool) -> bool {
    match value.map(|v| v.trim().to_ascii_lowercase()) {
        Some(v) if matches!(v.as_str(), "1" | "true" | "yes" | "on") => true,
        Some(v) if matches!(v.as_str(), "0" | "false" | "no" | "off") => false,
        _ => default,
    }
}

/// Destination access policy (applies to proxy targets, redirect hops and
/// relay targets).
#[derive(Debug, Clone, Default)]
pub struct HostPolicy {
    /// Normalised allow-list patterns. Empty = allow every host.
    pub allowed: Vec<String>,
    /// Reject localhost / private / link-local IP literals.
    pub block_private: bool,
}

impl HostPolicy {
    pub fn new(allowed_hosts: Option<&str>, block_private: bool) -> Self {
        let allowed =
            allowed_hosts.unwrap_or("").split(',').map(normalize_hostname).filter(|s| !s.is_empty()).collect();
        HostPolicy { allowed, block_private }
    }

    /// Check an already-parsed host.
    pub fn check(&self, host: &Host<&str>) -> Result<(), Reject> {
        let name = match host {
            Host::Domain(d) => normalize_hostname(d),
            Host::Ipv4(ip) => ip.to_string(),
            Host::Ipv6(ip) => ip.to_string(),
        };
        if self.block_private {
            let private = match host {
                Host::Domain(_) => is_local_hostname(&name),
                Host::Ipv4(ip) => is_private_ip(IpAddr::V4(*ip)),
                Host::Ipv6(ip) => is_private_ip(IpAddr::V6(*ip)),
            };
            if private {
                return Err(Reject::forbidden(format!(
                    "destination '{name}' is a private/loopback address (BLOCK_PRIVATE)"
                )));
            }
        }
        if !self.allowed.is_empty() && !self.allowed.iter().any(|p| host_matches(p, &name)) {
            return Err(Reject::forbidden(format!("destination '{name}' is not in ALLOWED_HOSTS")));
        }
        Ok(())
    }

    /// Check a raw host string (e.g. the `host` query param of the relay).
    /// Returns the normalised host to connect to.
    pub fn check_str(&self, raw: &str) -> Result<String, Reject> {
        let host = parse_host(raw)?;
        self.check(&host.as_ref_host())?;
        Ok(match host {
            Host::Domain(d) => d,
            Host::Ipv4(ip) => ip.to_string(),
            Host::Ipv6(ip) => ip.to_string(),
        })
    }
}

trait AsRefHost {
    fn as_ref_host(&self) -> Host<&str>;
}
impl AsRefHost for Host<String> {
    fn as_ref_host(&self) -> Host<&str> {
        match self {
            Host::Domain(d) => Host::Domain(d.as_str()),
            Host::Ipv4(ip) => Host::Ipv4(*ip),
            Host::Ipv6(ip) => Host::Ipv6(*ip),
        }
    }
}

/// Parse a bare hostname / IP literal (IPv6 with or without brackets).
/// Applies WHATWG host parsing, so `2130706433` and `0x7f.1` become 127.0.0.1.
pub fn parse_host(raw: &str) -> Result<Host<String>, Reject> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(Reject::bad_request("missing host"));
    }
    if let Ok(ip) = raw.parse::<Ipv6Addr>() {
        return Ok(Host::Ipv6(ip));
    }
    let host = Host::parse(raw).map_err(|e| Reject::bad_request(format!("invalid host '{raw}': {e}")))?;
    Ok(match host {
        Host::Domain(d) => {
            let d = normalize_hostname(&d);
            if d.is_empty() {
                return Err(Reject::bad_request("missing host"));
            }
            Host::Domain(d)
        }
        other => other,
    })
}

/// Lowercase, trim whitespace and a single trailing dot.
pub fn normalize_hostname(h: &str) -> String {
    let h = h.trim().to_ascii_lowercase();
    let h = h.strip_prefix('[').and_then(|s| s.strip_suffix(']')).map(str::to_string).unwrap_or(h);
    h.strip_suffix('.').map(str::to_string).unwrap_or(h)
}

/// Match a normalised hostname against an allow-list pattern.
/// `*` matches everything; `*.example.com` matches any subdomain of
/// example.com (but not example.com itself); anything else is an exact match.
pub fn host_matches(pattern: &str, host: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host.len() > suffix.len() + 1
            && host.ends_with(suffix)
            && host.as_bytes()[host.len() - suffix.len() - 1] == b'.';
    }
    pattern == host
}

pub fn is_local_hostname(h: &str) -> bool {
    let h = normalize_hostname(h);
    h == "localhost" || h.ends_with(".localhost")
}

/// Loopback, private, link-local, unspecified, CGNAT, multicast/broadcast and
/// IPv6 ULA / link-local addresses. IPv4-mapped IPv6 is unwrapped.
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_v4(v4);
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || (seg0 & 0xfe00) == 0xfc00 // fc00::/7 unique local
                || (seg0 & 0xffc0) == 0xfe80 // fe80::/10 link local
                || (seg0 & 0xff00) == 0xff00 // multicast
        }
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0 // 0.0.0.0/8 ("this network", incl. 0.0.0.0)
        || o[0] == 127 // loopback
        || o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 169 && o[1] == 254) // link local / cloud metadata
        || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT 100.64/10
        || o[0] >= 224 // multicast, reserved, broadcast
}

// ---------------------------------------------------------------------------
// Target URL parsing
// ---------------------------------------------------------------------------

/// Parse and validate an absolute http(s) proxy target URL.
pub fn parse_target_url(raw: Option<&str>) -> Result<Url, Reject> {
    let raw = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Reject::bad_request("missing 'url' query parameter (absolute http(s) URL)"))?;
    let url = Url::parse(raw).map_err(|e| Reject::bad_request(format!("invalid url: {e}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(Reject::bad_request(format!(
                "unsupported url scheme '{other}': only http and https are allowed"
            )))
        }
    }
    if url.host().is_none() {
        return Err(Reject::bad_request("url has no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Reject::bad_request("credentials in url are not supported; send an authorization header"));
    }
    Ok(url)
}

/// Validate a URL (initial target or redirect hop) against the policy.
pub fn check_url(policy: &HostPolicy, url: &Url) -> Result<(), Reject> {
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(Reject::bad_request(format!("unsupported url scheme '{other}'"))),
    }
    let host = url.host().ok_or_else(|| Reject::bad_request("url has no host"))?;
    policy.check(&host)
}

// ---------------------------------------------------------------------------
// Header filtering
// ---------------------------------------------------------------------------

const HOP_BY_HOP: &[&str] = &["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "trailers"];

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name) || name.starts_with("proxy-")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestHeader {
    /// Do not forward.
    Drop,
    /// Forward unchanged.
    Keep,
    /// Forward under a different name.
    Rename(&'static str),
}

/// Decide what to do with an incoming request header (name must be lowercase).
pub fn classify_request_header(name: &str) -> RequestHeader {
    match name {
        "x-owc-cookie" => RequestHeader::Rename("cookie"),
        "host" | "origin" | "referer" | "cookie" | "x-real-ip" | "content-length" | "accept-encoding"
        | "true-client-ip" | "forwarded" | "via" => RequestHeader::Drop,
        n if is_hop_by_hop(n) => RequestHeader::Drop,
        n if n.starts_with("cf-")
            || n.starts_with("x-forwarded-")
            || n.starts_with("sec-")
            || n.starts_with("x-owc-") =>
        {
            RequestHeader::Drop
        }
        _ => RequestHeader::Keep,
    }
}

/// Filter a list of request headers for forwarding upstream.
pub fn filter_request_headers<'a>(headers: impl IntoIterator<Item = (&'a str, &'a str)>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, value) in headers {
        let lname = name.to_ascii_lowercase();
        match classify_request_header(&lname) {
            RequestHeader::Drop => {}
            RequestHeader::Keep => out.push((lname, value.to_string())),
            RequestHeader::Rename(to) => out.push((to.to_string(), value.to_string())),
        }
    }
    out
}

/// Whether an upstream response header should be copied to the client.
/// `decoded` = the runtime transparently decoded the body (content-encoding
/// was present), in which case encoding/length headers no longer apply.
pub fn keep_response_header(name: &str, decoded: bool) -> bool {
    let name = name.to_ascii_lowercase();
    if is_hop_by_hop(&name) {
        return false;
    }
    if decoded && (name == "content-encoding" || name == "content-length") {
        return false;
    }
    !(name == "set-cookie"
        || name.starts_with("content-security-policy")
        || name == "x-frame-options"
        || name == "strict-transport-security"
        || name.starts_with("access-control-")
        || name == "cross-origin-resource-policy"
        || name == "cross-origin-opener-policy"
        || name == "cross-origin-embedder-policy"
        || name == "timing-allow-origin"
        || name.starts_with("x-owc-"))
}

/// `access-control-allow-headers` value for a preflight response.
pub fn preflight_allow_headers(requested: Option<&str>) -> String {
    match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => r.to_string(),
        None => "*".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Redirects
// ---------------------------------------------------------------------------

pub fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

/// Method to use after following a redirect (fetch-spec semantics):
/// 303 → GET (unless HEAD); 301/302 turn POST into GET; 307/308 preserve.
/// Returns `(new_method, keep_body)`.
pub fn redirect_method(status: u16, method: &str) -> (String, bool) {
    let m = method.to_ascii_uppercase();
    match status {
        303 if m != "HEAD" => ("GET".into(), false),
        301 | 302 if m == "POST" => ("GET".into(), false),
        _ => {
            let keep = !(m == "GET" || m == "HEAD");
            (m, keep)
        }
    }
}

/// Resolve a `location` header against the current URL.
pub fn resolve_location(base: &Url, location: &str) -> Result<Url, Reject> {
    base.join(location.trim())
        .map_err(|e| Reject { status: 502, message: format!("invalid redirect location '{location}': {e}") })
}

/// Same origin check used to strip credentials on cross-origin redirects.
pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin()
}

// ---------------------------------------------------------------------------
// npm mirror
// ---------------------------------------------------------------------------

/// Build the upstream registry URL for `/__owc/npm/<rest>`. `rest` is the raw
/// (still percent-encoded) path after the prefix; `query` excludes the `?`.
pub fn npm_upstream_url(registry: &str, rest: &str, query: Option<&str>) -> Result<String, Reject> {
    let rest = rest.trim_start_matches('/');
    if rest.is_empty() {
        return Err(Reject::bad_request("missing package path"));
    }
    if rest.split('/').any(|seg| seg == ".." || seg == "." || seg.eq_ignore_ascii_case("%2e%2e")) {
        return Err(Reject::bad_request("invalid package path"));
    }
    let base = registry.trim().trim_end_matches('/');
    let base = if base.is_empty() { DEFAULT_NPM_REGISTRY } else { base };
    let mut out = format!("{base}/{rest}");
    if let Some(q) = query.filter(|q| !q.is_empty()) {
        out.push('?');
        out.push_str(q);
    }
    Ok(out)
}

pub fn is_tarball_path(path: &str) -> bool {
    path.ends_with(".tgz")
}

/// Cache variant for metadata requests: abbreviated (corgi) vs full packument.
pub fn npm_accept_variant(accept: Option<&str>) -> &'static str {
    match accept {
        Some(a) if a.contains("application/vnd.npm.install-v1+json") => "corgi",
        Some(a) if a.contains("json") => "json",
        _ => "default",
    }
}

/// Encoding to compress an npm metadata response with, from the client's Accept-Encoding.
/// Metadata is large JSON (typescript's abbreviated packument is ~9 MB, ~1.7 MB gzipped) whose
/// content type Cloudflare does not compress on its own, and cached copies come back decoded.
pub fn pick_encoding(accept_encoding: Option<&str>) -> Option<&'static str> {
    let mut gzip = false;
    for item in accept_encoding?.split(',') {
        let mut parts = item.split(';');
        let name = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let refused =
            parts.any(|p| p.trim().strip_prefix("q=").and_then(|q| q.trim().parse::<f32>().ok()) == Some(0.0));
        match name.as_str() {
            "br" if !refused => return Some("br"),
            "gzip" if !refused => gzip = true,
            _ => {}
        }
    }
    gzip.then_some("gzip")
}

pub const TARBALL_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
pub const METADATA_CACHE_CONTROL: &str = "public, max-age=300";

// ---------------------------------------------------------------------------
// Relay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayTarget {
    pub host: String,
    pub port: u16,
    pub tls: bool,
}

/// Parse `host`, `port`, `tls` relay query params and apply the policy.
pub fn parse_relay_target(
    policy: &HostPolicy,
    host: Option<&str>,
    port: Option<&str>,
    tls: Option<&str>,
) -> Result<RelayTarget, Reject> {
    let host = host.ok_or_else(|| Reject::bad_request("missing 'host' query parameter"))?;
    let port: u16 = port
        .ok_or_else(|| Reject::bad_request("missing 'port' query parameter"))?
        .trim()
        .parse()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| Reject::bad_request("invalid 'port' (1-65535)"))?;
    let tls = parse_bool(tls, false);
    let host = policy.check_str(host)?;
    Ok(RelayTarget { host, port, tls })
}

/// WebSocket close reasons are limited to 123 bytes of UTF-8.
pub fn truncate_close_reason(reason: &str) -> String {
    let mut end = reason.len().min(123);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    reason[..end].to_string()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> HostPolicy {
        HostPolicy::new(None, true)
    }

    #[test]
    fn bools() {
        assert!(parse_bool(Some("true"), false));
        assert!(parse_bool(Some(" TRUE "), false));
        assert!(!parse_bool(Some("false"), true));
        assert!(!parse_bool(Some("0"), true));
        assert!(parse_bool(None, true));
        assert!(parse_bool(Some("garbage"), true));
        assert!(!parse_bool(Some(""), false));
    }

    #[test]
    fn health() {
        let v: serde_json::Value = serde_json::from_str(&health_json(true)).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["name"], "owc-proxy");
        assert_eq!(v["version"], VERSION);
        assert_eq!(v["relay"], true);
        let e: serde_json::Value = serde_json::from_str(&error_json("x \"y\"")).unwrap();
        assert_eq!(e["error"], "x \"y\"");
    }

    #[test]
    fn target_urls() {
        assert!(parse_target_url(Some("https://example.com/a?b=c")).is_ok());
        assert!(parse_target_url(Some("http://example.com")).is_ok());
        assert_eq!(parse_target_url(None).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("")).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("/relative")).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("ftp://example.com/")).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("file:///etc/passwd")).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("javascript:alert(1)")).unwrap_err().status, 400);
        assert_eq!(parse_target_url(Some("https://u:p@example.com/")).unwrap_err().status, 400);
    }

    #[test]
    fn private_ips() {
        for ip in [
            "127.0.0.1",
            "127.1.2.3",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:10.1.1.1",
        ] {
            assert!(is_private_ip(ip.parse().unwrap()), "{ip} should be private");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "172.32.0.1", "172.15.0.1", "192.169.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]
        {
            assert!(!is_private_ip(ip.parse().unwrap()), "{ip} should be public");
        }
    }

    #[test]
    fn block_private_urls() {
        let p = open();
        let chk = |u: &str| check_url(&p, &Url::parse(u).unwrap());
        assert!(chk("https://example.com/").is_ok());
        assert!(chk("https://8.8.8.8/").is_ok());
        for u in [
            "http://localhost/",
            "http://LOCALHOST./",
            "http://foo.localhost:3000/",
            "http://127.0.0.1/",
            "http://2130706433/",
            "http://0x7f.1/",
            "http://[::1]/",
            "http://10.1.2.3/",
            "http://169.254.169.254/latest/meta-data",
            "http://0.0.0.0/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "http://[::ffff:192.168.0.1]/",
        ] {
            assert_eq!(chk(u).unwrap_err().status, 403, "{u}");
        }
        let off = HostPolicy::new(None, false);
        assert!(check_url(&off, &Url::parse("http://127.0.0.1:8080/").unwrap()).is_ok());
        assert!(check_url(&off, &Url::parse("http://localhost/").unwrap()).is_ok());
    }

    #[test]
    fn allow_list() {
        let p = HostPolicy::new(Some(" registry.npmjs.org, *.github.com ,EXAMPLE.com. ,"), true);
        assert_eq!(p.allowed, vec!["registry.npmjs.org", "*.github.com", "example.com"]);
        let ok = |h: &str| p.check_str(h).is_ok();
        assert!(ok("registry.npmjs.org"));
        assert!(ok("Registry.NPMJS.org."));
        assert!(ok("api.github.com"));
        assert!(ok("a.b.github.com"));
        assert!(!ok("github.com"));
        assert!(!ok("evilgithub.com"));
        assert!(!ok("github.com.evil.net"));
        assert!(ok("example.com"));
        assert!(!ok("www.example.com"));
        assert_eq!(p.check_str("npmjs.org").unwrap_err().status, 403);
        // private block wins even if allow-listed
        let p2 = HostPolicy::new(Some("localhost,*"), true);
        assert_eq!(p2.check_str("localhost").unwrap_err().status, 403);
        assert!(p2.check_str("anything.dev").is_ok());
        // empty list allows all
        assert!(HostPolicy::new(Some(""), true).check_str("x.y").is_ok());
        assert!(HostPolicy::new(Some(" , "), true).check_str("x.y").is_ok());
    }

    #[test]
    fn wildcard_matching() {
        assert!(host_matches("*", "anything"));
        assert!(host_matches("*.a.com", "b.a.com"));
        assert!(!host_matches("*.a.com", "a.com"));
        assert!(!host_matches("*.a.com", "ba.com"));
        assert!(!host_matches("*.a.com", ".a.com"));
        assert!(host_matches("a.com", "a.com"));
        assert!(!host_matches("a.com", "b.a.com"));
    }

    #[test]
    fn relay_hosts() {
        let p = open();
        let t = parse_relay_target(&p, Some("example.com"), Some("80"), None).unwrap();
        assert_eq!(t, RelayTarget { host: "example.com".into(), port: 80, tls: false });
        let t = parse_relay_target(&p, Some("Example.COM"), Some("443"), Some("1")).unwrap();
        assert_eq!(t.host, "example.com");
        assert!(t.tls);
        assert_eq!(parse_relay_target(&p, Some("127.0.0.1"), Some("80"), None).unwrap_err().status, 403);
        assert_eq!(parse_relay_target(&p, Some("::1"), Some("80"), None).unwrap_err().status, 403);
        assert_eq!(parse_relay_target(&p, Some("[::1]"), Some("80"), None).unwrap_err().status, 403);
        assert_eq!(parse_relay_target(&p, Some("localhost"), Some("80"), None).unwrap_err().status, 403);
        assert_eq!(parse_relay_target(&p, None, Some("80"), None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some("a.com"), None, None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some("a.com"), Some("0"), None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some("a.com"), Some("70000"), None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some("a.com"), Some("x"), None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some(""), Some("1"), None).unwrap_err().status, 400);
        assert_eq!(parse_relay_target(&p, Some("a b"), Some("1"), None).unwrap_err().status, 400);
        let off = HostPolicy::new(None, false);
        let t = parse_relay_target(&off, Some("::1"), Some("5432"), Some("0")).unwrap();
        assert_eq!(t.host, "::1");
        assert!(!t.tls);
    }

    #[test]
    fn request_headers() {
        let input = [
            ("Host", "proxy.dev"),
            ("Origin", "https://app"),
            ("Referer", "https://app/x"),
            ("Cookie", "session=mine"),
            ("CF-Connecting-IP", "1.2.3.4"),
            ("cf-ray", "x"),
            ("X-Forwarded-For", "1.2.3.4"),
            ("X-Forwarded-Proto", "https"),
            ("X-Real-IP", "1.2.3.4"),
            ("Sec-Fetch-Mode", "cors"),
            ("sec-ch-ua", "x"),
            ("Connection", "keep-alive"),
            ("Keep-Alive", "5"),
            ("Transfer-Encoding", "chunked"),
            ("Upgrade", "h2c"),
            ("TE", "trailers"),
            ("Trailer", "x"),
            ("Proxy-Authorization", "x"),
            ("Proxy-Connection", "x"),
            ("Content-Length", "3"),
            ("Accept-Encoding", "gzip"),
            ("X-OWC-Internal", "1"),
            ("Accept", "application/json"),
            ("Authorization", "Bearer t"),
            ("Content-Type", "text/plain"),
            ("User-Agent", "node"),
            ("X-Custom", "1"),
            ("X-OWC-Cookie", "a=1; b=2"),
        ];
        let out = filter_request_headers(input.iter().copied());
        assert_eq!(
            out,
            vec![
                ("accept".to_string(), "application/json".to_string()),
                ("authorization".into(), "Bearer t".into()),
                ("content-type".into(), "text/plain".into()),
                ("user-agent".into(), "node".into()),
                ("x-custom".into(), "1".into()),
                ("cookie".into(), "a=1; b=2".into()),
            ]
        );
    }

    #[test]
    fn response_headers() {
        for h in ["content-type", "etag", "cache-control", "location", "x-powered-by", "vary", "last-modified"] {
            assert!(keep_response_header(h, true), "{h}");
        }
        for h in [
            "set-cookie",
            "Set-Cookie",
            "content-security-policy",
            "content-security-policy-report-only",
            "x-frame-options",
            "strict-transport-security",
            "connection",
            "transfer-encoding",
            "keep-alive",
            "proxy-authenticate",
            "access-control-allow-origin",
            "cross-origin-resource-policy",
            "cross-origin-embedder-policy",
            "x-owc-final-url",
        ] {
            assert!(!keep_response_header(h, false), "{h}");
        }
        assert!(keep_response_header("content-encoding", false));
        assert!(keep_response_header("content-length", false));
        assert!(!keep_response_header("content-encoding", true));
        assert!(!keep_response_header("Content-Length", true));
    }

    #[test]
    fn preflight() {
        assert_eq!(preflight_allow_headers(None), "*");
        assert_eq!(preflight_allow_headers(Some("  ")), "*");
        assert_eq!(preflight_allow_headers(Some("x-owc-cookie, content-type")), "x-owc-cookie, content-type");
    }

    #[test]
    fn redirects() {
        assert!(is_redirect_status(301) && is_redirect_status(308));
        assert!(!is_redirect_status(304) && !is_redirect_status(200));
        assert_eq!(redirect_method(303, "POST"), ("GET".into(), false));
        assert_eq!(redirect_method(303, "HEAD"), ("HEAD".into(), false));
        assert_eq!(redirect_method(302, "POST"), ("GET".into(), false));
        assert_eq!(redirect_method(301, "post"), ("GET".into(), false));
        assert_eq!(redirect_method(301, "PUT"), ("PUT".into(), true));
        assert_eq!(redirect_method(307, "POST"), ("POST".into(), true));
        assert_eq!(redirect_method(308, "GET"), ("GET".into(), false));
        let base = Url::parse("http://github.com/a/b").unwrap();
        assert_eq!(resolve_location(&base, "https://github.com/").unwrap().as_str(), "https://github.com/");
        assert_eq!(resolve_location(&base, "/x?y").unwrap().as_str(), "http://github.com/x?y");
        assert_eq!(resolve_location(&base, "c").unwrap().as_str(), "http://github.com/a/c");
        assert!(same_origin(&base, &Url::parse("http://github.com/z").unwrap()));
        assert!(!same_origin(&base, &Url::parse("https://github.com/z").unwrap()));
    }

    #[test]
    fn npm_urls() {
        let r = DEFAULT_NPM_REGISTRY;
        assert_eq!(npm_upstream_url(r, "express", None).unwrap(), "https://registry.npmjs.org/express");
        assert_eq!(
            npm_upstream_url("https://r.example/npm/", "/@types%2fnode", Some("")).unwrap(),
            "https://r.example/npm/@types%2fnode"
        );
        assert_eq!(
            npm_upstream_url(r, "@types/node", Some("write=true")).unwrap(),
            "https://registry.npmjs.org/@types/node?write=true"
        );
        assert_eq!(
            npm_upstream_url(r, "express/-/express-4.21.2.tgz", None).unwrap(),
            "https://registry.npmjs.org/express/-/express-4.21.2.tgz"
        );
        assert_eq!(npm_upstream_url("", "x", None).unwrap(), "https://registry.npmjs.org/x");
        assert_eq!(npm_upstream_url(r, "", None).unwrap_err().status, 400);
        assert_eq!(npm_upstream_url(r, "a/../b", None).unwrap_err().status, 400);
        assert_eq!(npm_upstream_url(r, "a/%2E%2E/b", None).unwrap_err().status, 400);
        assert!(is_tarball_path("/__owc/npm/express/-/express-4.21.2.tgz"));
        assert!(!is_tarball_path("/__owc/npm/express"));
        assert_eq!(
            npm_accept_variant(Some("application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8")),
            "corgi"
        );
        assert_eq!(npm_accept_variant(Some("application/json")), "json");
        assert_eq!(npm_accept_variant(None), "default");
    }

    #[test]
    fn close_reason() {
        assert_eq!(truncate_close_reason("short"), "short");
        let long = "é".repeat(100);
        let t = truncate_close_reason(&long);
        assert!(t.len() <= 123);
        assert!(long.starts_with(&t));
    }

    #[test]
    fn picks_metadata_encoding() {
        assert_eq!(pick_encoding(Some("gzip, deflate, br, zstd")), Some("br"));
        assert_eq!(pick_encoding(Some("gzip, deflate")), Some("gzip"));
        assert_eq!(pick_encoding(Some("br;q=0, gzip;q=0.5")), Some("gzip"));
        assert_eq!(pick_encoding(Some("identity")), None);
        assert_eq!(pick_encoding(Some("gzip;q=0")), None);
        assert_eq!(pick_encoding(None), None);
    }
}
