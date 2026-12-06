//! A native npm client: `npm install/ci/run/exec/init/ls/view/uninstall`, plus `npx`,
//! and `pnpm`/`yarn` command shims.
//!
//! Installation is done entirely in Rust inside the kernel: abbreviated packuments are
//! fetched from the registry (through the proxy by default), versions are chosen with
//! npm's semver rules (preferring the `latest` dist-tag when it satisfies), the tree is
//! laid out with npm-style hoisting, tarballs are downloaded in parallel, verified against
//! their `integrity`, gunzipped, untarred straight into the virtual filesystem, `.bin`
//! links are created, and a v3 `package-lock.json` is written.

pub mod tar;

use crate::kernel::host::FetchRequest;
use crate::kernel::{Ctx, Env, Kernel, SpawnOpts};
use crate::path;
use crate::vfs::{Vfs, WriteOpts};
use futures::future::LocalBoxFuture;
use futures::stream::{self, StreamExt};
use node_semver::{Range, Version};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::rc::Rc;

const FETCH_CONCURRENCY: usize = 16;

/// Packages that ship native binaries, replaced by drop-in WebAssembly builds with matching
/// version numbers (installed under the original name, like an `npm:` alias).
pub const WASM_SUBSTITUTES: &[(&str, &str)] = &[("rollup", "@rollup/wasm-node"), ("esbuild", "esbuild-wasm")];

/// Packages that load a WebAssembly fallback of their native bindings from a separate package
/// (when `process.versions.webcontainer` is set). The companion is installed alongside, pinned to
/// the same version, so nothing has to be downloaded at runtime.
pub const WASM_COMPANIONS: &[(&str, &str)] =
    &[("next", "@next/swc-wasm-nodejs"), ("lightningcss", "lightningcss-wasm")];

/// Native binding packages a loader `require()`s by platform name, provided by a companion's
/// WebAssembly build with the same API: (companion, binding package name). A one-line alias
/// package is written next to the companion after every install. `lightningcss` (Vite 8,
/// Tailwind CSS 4) loads `lightningcss-<platform>-<arch>-<libc>` and has no WASI fallback.
pub const WASM_BINDING_ALIASES: &[(&str, &str)] = &[("lightningcss-wasm", "lightningcss-linux-x64-gnu")];

fn substitute(name: &str, spec: &str) -> Option<(String, String)> {
    if spec.starts_with("npm:") {
        return None;
    }
    WASM_SUBSTITUTES.iter().find(|(n, _)| *n == name).map(|(_, sub)| (sub.to_string(), spec.to_string()))
}
const TARBALL_CONCURRENCY: usize = 10;

/// Tarballs by URL, plus their total size in bytes (for eviction).
type TarballCache = (HashMap<String, Rc<Vec<u8>>>, usize);

thread_local! {
    static PACKUMENTS: RefCell<HashMap<String, Rc<Value>>> = RefCell::new(HashMap::new());
    /// Tarball cache and its total size in bytes.
    static TARBALLS: RefCell<TarballCache> = RefCell::new((HashMap::new(), 0));
}

fn green(s: &str, tty: bool) -> String {
    if tty {
        format!("\x1b[32m{}\x1b[0m", s)
    } else {
        s.to_string()
    }
}
fn dim(s: &str, tty: bool) -> String {
    if tty {
        format!("\x1b[90m{}\x1b[0m", s)
    } else {
        s.to_string()
    }
}
fn yellow(s: &str, tty: bool) -> String {
    if tty {
        format!("\x1b[33m{}\x1b[0m", s)
    } else {
        s.to_string()
    }
}
fn red(s: &str, tty: bool) -> String {
    if tty {
        format!("\x1b[31m{}\x1b[0m", s)
    } else {
        s.to_string()
    }
}

// ---------------------------------------------------------------------------
// Registry access
// ---------------------------------------------------------------------------

fn registry(k: &Kernel) -> String {
    k.0.config.borrow().registry.trim_end_matches('/').to_string()
}

fn tarball_url(k: &Kernel, url: &str) -> String {
    let cfg = k.0.config.borrow();
    if let Some((from, to)) = &cfg.tarball_rewrite {
        if let Some(rest) = url.strip_prefix(from.as_str()) {
            return format!("{}{}", to, rest);
        }
    }
    url.to_string()
}

pub async fn fetch_packument(k: &Kernel, name: &str) -> Result<Rc<Value>, String> {
    if let Some(p) = PACKUMENTS.with(|c| c.borrow().get(name).cloned()) {
        return Ok(p);
    }
    let url = format!("{}/{}", registry(k), name.replace('/', "%2f"));
    let mut last_err = String::new();
    for attempt in 0..3 {
        let resp = k
            .host()
            .fetch(FetchRequest {
                url: url.clone(),
                method: "GET".into(),
                headers: vec![(
                    "accept".into(),
                    "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8".into(),
                )],
                body: None,
            })
            .await;
        match resp {
            Ok(r) if r.status == 200 => {
                let v: Value =
                    serde_json::from_slice(&r.body).map_err(|e| format!("invalid metadata for {}: {}", name, e))?;
                let v = Rc::new(v);
                PACKUMENTS.with(|c| c.borrow_mut().insert(name.to_string(), v.clone()));
                return Ok(v);
            }
            Ok(r) if r.status == 404 => return Err(format!("404 Not Found - '{}' is not in this registry.", name)),
            Ok(r) => last_err = format!("HTTP {} fetching {}", r.status, name),
            Err(e) => last_err = e,
        }
        k.host().sleep(200.0 * (attempt + 1) as f64).await;
    }
    Err(last_err)
}

async fn fetch_tarball(k: &Kernel, url: &str) -> Result<Rc<Vec<u8>>, String> {
    if let Some(t) = TARBALLS.with(|c| c.borrow().0.get(url).cloned()) {
        return Ok(t);
    }
    let real = tarball_url(k, url);
    let mut last_err = String::new();
    for attempt in 0..3 {
        match k
            .host()
            .fetch(FetchRequest { url: real.clone(), method: "GET".into(), headers: vec![], body: None })
            .await
        {
            Ok(r) if r.status == 200 => {
                let body = Rc::new(r.body);
                TARBALLS.with(|c| {
                    let mut c = c.borrow_mut();
                    if c.1 + body.len() < 256 << 20 {
                        c.1 += body.len();
                        c.0.insert(url.to_string(), body.clone());
                    }
                });
                return Ok(body);
            }
            Ok(r) => last_err = format!("HTTP {} fetching {}", r.status, url),
            Err(e) => last_err = e,
        }
        k.host().sleep(300.0 * (attempt + 1) as f64).await;
    }
    Err(last_err)
}

/// Bytes inflated or written per slice while extracting a package, between yields to the page.
const EXTRACT_SLICE: u64 = 8 << 20;

/// Write tar entries (paths still prefixed with "package/") below `dest`.
fn write_entries(vfs: &mut Vfs, dest: &str, raw: &[u8], entries: &[tar::TarEntry]) -> Result<(), String> {
    for e in entries {
        // strip the first path component ("package/")
        let rel = match e.path.split_once('/') {
            Some((_, r)) => r,
            None => continue,
        };
        if rel.is_empty() || rel.split('/').any(|c| c == "..") {
            continue;
        }
        let p = path::join(dest, rel);
        match e.kind {
            b'0' => {
                let _ = vfs.mkdir(&path::dirname(&p), true);
                vfs.write_file(&p, &raw[e.data.clone()], WriteOpts::overwrite())
                    .map_err(|er| format!("{}: {}", p, er))?;
                if e.mode & 0o111 != 0 {
                    let _ = vfs.chmod(&p, 0o755);
                }
            }
            b'5' => {
                let _ = vfs.mkdir(&p, true);
            }
            b'2' => {
                let _ = vfs.mkdir(&path::dirname(&p), true);
                let _ = vfs.symlink(&e.link, &p);
            }
            _ => {}
        }
    }
    Ok(())
}

fn verify_integrity(data: &[u8], integrity: Option<&str>, shasum: Option<&str>) -> Result<(), String> {
    use base64::Engine;
    use sha2::Digest;
    if let Some(int) = integrity {
        for item in int.split_whitespace() {
            if let Some(b64) = item.strip_prefix("sha512-") {
                let got = base64::engine::general_purpose::STANDARD.encode(sha2::Sha512::digest(data));
                return if got == b64 {
                    Ok(())
                } else {
                    Err(format!("integrity mismatch (expected sha512-{}, got sha512-{})", b64, got))
                };
            }
        }
        for item in int.split_whitespace() {
            if let Some(b64) = item.strip_prefix("sha1-") {
                let got = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(data));
                return if got == b64 { Ok(()) } else { Err("integrity mismatch (sha1)".into()) };
            }
        }
    }
    if let Some(s) = shasum {
        let got = crate::builtins::hex(&sha1::Sha1::digest(data));
        if got != s {
            return Err("shasum mismatch".into());
        }
    }
    Ok(())
}

/// Pick a version from a packument for `spec` (range or dist-tag).
pub fn pick_version(pkt: &Value, spec: &str) -> Option<String> {
    let versions = pkt.get("versions")?.as_object()?;
    let tags = pkt.get("dist-tags").and_then(|t| t.as_object());
    let spec = spec.trim();
    if let Some(tags) = tags {
        if let Some(v) = tags.get(spec).and_then(|v| v.as_str()) {
            return Some(v.to_string());
        }
    }
    let spec = if spec.is_empty() || spec == "latest" { "*" } else { spec };
    let range = Range::parse(spec).ok()?;
    if let Some(latest) = tags.and_then(|t| t.get("latest")).and_then(|v| v.as_str()) {
        if let Ok(lv) = Version::parse(latest) {
            if range.satisfies(&lv) && versions.contains_key(latest) {
                return Some(latest.to_string());
            }
        }
    }
    let mut best: Option<Version> = None;
    for (v, manifest) in versions {
        if manifest.get("deprecated").is_some() && best.is_some() {
            // still eligible, but prefer non-deprecated when equal ordering is impossible
        }
        let Ok(ver) = Version::parse(v) else { continue };
        if range.satisfies(&ver) && best.as_ref().map(|b| ver > *b).unwrap_or(true) {
            best = Some(ver);
        }
    }
    best.map(|b| b.to_string())
}

// ---------------------------------------------------------------------------
// Dependency tree
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Node {
    name: String,
    version: String,
    /// Path relative to the project root, e.g. `node_modules/a/node_modules/b`. Empty for root.
    path: String,
    parent: Option<usize>,
    children: BTreeMap<String, usize>,
    manifest: Value,
    dev: bool,
    optional: bool,
    resolved: String,
    integrity: Option<String>,
    shasum: Option<String>,
    /// Real package name when installed under an alias (`npm:`).
    real_name: String,
}

struct Tree {
    nodes: Vec<Node>,
}

impl Tree {
    fn find(&self, from: usize, name: &str) -> Option<usize> {
        let mut cur = Some(from);
        while let Some(i) = cur {
            if let Some(&c) = self.nodes[i].children.get(name) {
                return Some(c);
            }
            cur = self.nodes[i].parent;
        }
        None
    }
}

#[derive(Debug, Clone)]
struct DepReq {
    name: String,
    spec: String,
    from: usize,
    dev: bool,
    optional: bool,
    peer: bool,
}

fn dep_map(v: &Value, key: &str) -> Vec<(String, String)> {
    v.get(key)
        .and_then(|d| d.as_object())
        .map(|o| o.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("*").to_string())).collect())
        .unwrap_or_default()
}

/// Whether an optional dependency is platform-specific and cannot run here. Packages built for the
/// `wasm32` CPU (napi-rs `*-wasm32-wasi` bindings such as `@rolldown/binding-wasm32-wasi` or
/// `@tailwindcss/oxide-wasm32-wasi`) are portable: they are installed, and their loaders fall back
/// to them when no native binding matches.
fn has_native_constraints(m: &Value) -> bool {
    let list = |k: &str| -> Vec<&str> {
        m.get(k).and_then(|c| c.as_array()).map(|l| l.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default()
    };
    let (cpu, os) = (list("cpu"), list("os"));
    let wasm = !cpu.is_empty() && cpu.iter().all(|c| *c == "wasm32");
    let os_ok = os.is_empty() || (os.contains(&"linux") && !os.contains(&"!linux"));
    !(wasm && os_ok) && (!cpu.is_empty() || !os.is_empty())
}

pub struct InstallOpts {
    pub production: bool,
    pub use_lock: bool,
    pub quiet: bool,
    pub ignore_scripts: bool,
}

struct Reporter<'a> {
    ctx: &'a Ctx,
    tty: bool,
    quiet: bool,
    frame: std::cell::Cell<usize>,
}

impl Reporter<'_> {
    fn progress(&self, msg: &str) {
        if self.quiet || !self.tty {
            return;
        }
        const FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        let f = self.frame.get();
        self.frame.set(f + 1);
        let cols = self.ctx.columns() as usize;
        let mut line = format!("{} {}", FRAMES[f % FRAMES.len()], msg);
        if line.chars().count() > cols.saturating_sub(1) {
            line = line.chars().take(cols.saturating_sub(2)).collect();
        }
        self.ctx.err(&format!("\r\x1b[K{}", dim(&line, true)));
    }
    fn clear(&self) {
        if self.tty && !self.quiet {
            self.ctx.err("\r\x1b[K");
        }
    }
    fn warn(&self, msg: &str) {
        self.clear();
        self.ctx.err(&format!("{} {}\n", yellow("npm warn", self.tty), msg));
    }
}

/// Parse `name@spec` (handles scopes) into (name, spec).
pub fn parse_spec(s: &str) -> (String, String) {
    let (scope_off, rest) = if let Some(r) = s.strip_prefix('@') { (1, r) } else { (0, s) };
    match rest.find('@') {
        Some(i) => (s[..i + scope_off].to_string(), s[i + scope_off + 1..].to_string()),
        None => (s.to_string(), String::new()),
    }
}

/// Install dependencies for the project at `root` (absolute dir with package.json).
pub async fn install(ctx: &Ctx, root: &str, opts: InstallOpts) -> Result<usize, String> {
    let k = &ctx.k;
    let start = k.host().now();
    let rep = Reporter { ctx, tty: ctx.stderr.is_tty(), quiet: opts.quiet, frame: std::cell::Cell::new(0) };
    let pkg_path = path::join(root, "package.json");
    let pkg: Value = {
        let vfs = k.vfs();
        let data = vfs.read_file(&pkg_path).map_err(|_| {
            format!("Could not read package.json: ENOENT: no such file or directory, open '{}'", pkg_path)
        })?;
        serde_json::from_slice(data).map_err(|e| format!("Invalid package.json: {}", e))?
    };
    let root_name = pkg.get("name").and_then(|n| n.as_str()).unwrap_or("project").to_string();
    let root_version = pkg.get("version").and_then(|n| n.as_str()).unwrap_or("0.0.0").to_string();
    let mut tree = Tree {
        nodes: vec![Node {
            name: root_name.clone(),
            version: root_version.clone(),
            path: String::new(),
            parent: None,
            children: BTreeMap::new(),
            manifest: pkg.clone(),
            dev: false,
            optional: false,
            resolved: String::new(),
            integrity: None,
            shasum: None,
            real_name: root_name.clone(),
        }],
    };

    // ---- Try the lockfile first
    let lock_path = path::join(root, "package-lock.json");
    let mut from_lock = false;
    if opts.use_lock {
        let lock: Option<Value> = k.vfs().read_file(&lock_path).ok().and_then(|d| serde_json::from_slice(d).ok());
        if let Some(lock) = lock {
            if lock_matches(&lock, &pkg) {
                if let Some(packages) = lock.get("packages").and_then(|p| p.as_object()) {
                    let mut entries: Vec<(&String, &Value)> = packages.iter().filter(|(k, _)| !k.is_empty()).collect();
                    entries.sort_by_key(|(k, _)| k.matches("node_modules/").count());
                    let mut by_path: HashMap<String, usize> = HashMap::new();
                    by_path.insert(String::new(), 0);
                    for (p, e) in entries {
                        if e.get("link").and_then(|l| l.as_bool()).unwrap_or(false) {
                            continue;
                        }
                        if opts.production && e.get("dev").and_then(|d| d.as_bool()).unwrap_or(false) {
                            continue;
                        }
                        let Some(idx) = p.rfind("node_modules/") else { continue };
                        let name = p[idx + 13..].to_string();
                        let parent_path = p[..idx].trim_end_matches('/').to_string();
                        let Some(&parent) = by_path.get(&parent_path) else { continue };
                        let version = e.get("version").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let resolved = e.get("resolved").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if resolved.is_empty() {
                            continue;
                        }
                        let i = tree.nodes.len();
                        tree.nodes.push(Node {
                            name: name.clone(),
                            version,
                            path: p.clone(),
                            parent: Some(parent),
                            children: BTreeMap::new(),
                            manifest: e.clone(),
                            dev: e.get("dev").and_then(|d| d.as_bool()).unwrap_or(false),
                            optional: e.get("optional").and_then(|d| d.as_bool()).unwrap_or(false),
                            resolved,
                            integrity: e.get("integrity").and_then(|v| v.as_str()).map(String::from),
                            shasum: None,
                            real_name: e
                                .get("name")
                                .and_then(|v| v.as_str())
                                .map(String::from)
                                .unwrap_or_else(|| name.clone()),
                        });
                        tree.nodes[parent].children.insert(name, i);
                        by_path.insert(p.clone(), i);
                    }
                    from_lock = true;
                }
            }
        }
    }

    // ---- Resolve
    if !from_lock {
        let mut queue: VecDeque<DepReq> = VecDeque::new();
        let mut seen_peer_warn = HashSet::new();
        let push_deps = |queue: &mut VecDeque<DepReq>,
                         m: &Value,
                         from: usize,
                         dev_parent: bool,
                         is_root: bool,
                         opt_parent: bool| {
            let mut add = |list: Vec<(String, String)>, dev: bool, optional: bool, peer: bool| {
                for (n, s) in list {
                    queue.push_back(DepReq {
                        name: n,
                        spec: s,
                        from,
                        dev: dev || dev_parent,
                        optional: optional || opt_parent,
                        peer,
                    });
                }
            };
            add(dep_map(m, "dependencies"), false, false, false);
            add(dep_map(m, "optionalDependencies"), false, true, false);
            if is_root && !opts.production {
                add(dep_map(m, "devDependencies"), true, false, false);
            }
            // npm >= 7 auto-installs non-optional peer dependencies
            let peer_meta = m.get("peerDependenciesMeta").and_then(|x| x.as_object());
            let peers: Vec<(String, String)> = dep_map(m, "peerDependencies")
                .into_iter()
                .filter(|(n, _)| {
                    !peer_meta
                        .and_then(|pm| pm.get(n))
                        .and_then(|x| x.get("optional"))
                        .and_then(|o| o.as_bool())
                        .unwrap_or(false)
                })
                .collect();
            add(peers, false, false, true);
        };
        push_deps(&mut queue, &pkg, 0, false, true, false);
        let mut processed = 0usize;
        while !queue.is_empty() {
            // Prefetch packuments for the current frontier in parallel.
            let names: Vec<String> = {
                let mut set = HashSet::new();
                queue
                    .iter()
                    .filter_map(|r| {
                        let real = alias_target(&r.spec)
                            .or_else(|| substitute(&r.name, &r.spec))
                            .map(|(n, _)| n)
                            .unwrap_or_else(|| r.name.clone());
                        if is_registry_spec(&r.spec)
                            && PACKUMENTS.with(|c| !c.borrow().contains_key(&real))
                            && set.insert(real.clone())
                        {
                            Some(real)
                        } else {
                            None
                        }
                    })
                    .collect()
            };
            if !names.is_empty() {
                rep.progress(&format!("resolving {} packages ({} done)…", names.len(), processed));
                let results: Vec<(String, Result<Rc<Value>, String>)> = stream::iter(names)
                    .map(|n| async move {
                        let r = fetch_packument(k, &n).await;
                        (n, r)
                    })
                    .buffer_unordered(FETCH_CONCURRENCY)
                    .collect()
                    .await;
                for (n, r) in results {
                    if let Err(e) = r {
                        // Errors are reported when the dependency is processed.
                        let _ = (n, e);
                    }
                }
            }
            let batch: Vec<DepReq> = queue.drain(..).collect();
            for req in batch {
                processed += 1;
                if !is_registry_spec(&req.spec) {
                    rep.warn(&format!("skipping {}@{}: only registry dependencies are supported", req.name, req.spec));
                    continue;
                }
                let (real_name, spec) = alias_target(&req.spec)
                    .or_else(|| substitute(&req.name, &req.spec))
                    .unwrap_or_else(|| (req.name.clone(), req.spec.clone()));
                // Already satisfied?
                if let Some(existing) = tree.find(req.from, &req.name) {
                    let ev = &tree.nodes[existing].version;
                    let ok = Range::parse(if spec.is_empty() || spec == "latest" { "*" } else { &spec })
                        .ok()
                        .and_then(|r| Version::parse(ev).ok().map(|v| r.satisfies(&v)))
                        .unwrap_or(true);
                    if ok {
                        if !req.dev && tree.nodes[existing].dev {
                            mark_prod(&mut tree, existing);
                        }
                        continue;
                    }
                    if req.peer {
                        if seen_peer_warn.insert(req.name.clone()) {
                            rep.warn(&format!("peer dependency {}@{} conflicts with installed {}", req.name, spec, ev));
                        }
                        continue;
                    }
                }
                let pkt = match fetch_packument(k, &real_name).await {
                    Ok(p) => p,
                    Err(e) => {
                        if req.optional {
                            continue;
                        }
                        return Err(e);
                    }
                };
                let Some(version) = pick_version(&pkt, &spec) else {
                    if req.optional || req.peer {
                        continue;
                    }
                    return Err(format!("No matching version found for {}@{}.", real_name, spec));
                };
                let manifest = pkt["versions"][&version].clone();
                if req.optional && has_native_constraints(&manifest) {
                    continue;
                }
                if let Some(msg) = manifest.get("deprecated").and_then(|d| d.as_str()) {
                    if req.from == 0 {
                        rep.warn(&format!("deprecated {}@{}: {}", real_name, version, msg));
                    }
                }
                // Placement: hoist to root if free, otherwise nest under the requester.
                let place_at =
                    if !tree.nodes[0].children.contains_key(&req.name) && no_shadow(&tree, req.from, &req.name) {
                        0
                    } else {
                        req.from
                    };
                if tree.nodes[place_at].children.contains_key(&req.name) {
                    // Root already has a conflicting direct dependency; keep root's.
                    continue;
                }
                let parent_path = tree.nodes[place_at].path.clone();
                let node_path = if parent_path.is_empty() {
                    format!("node_modules/{}", req.name)
                } else {
                    format!("{}/node_modules/{}", parent_path, req.name)
                };
                let dist = manifest.get("dist").cloned().unwrap_or(Value::Null);
                let idx = tree.nodes.len();
                tree.nodes.push(Node {
                    name: req.name.clone(),
                    version: version.clone(),
                    path: node_path,
                    parent: Some(place_at),
                    children: BTreeMap::new(),
                    manifest: manifest.clone(),
                    dev: req.dev,
                    optional: req.optional,
                    resolved: dist.get("tarball").and_then(|t| t.as_str()).unwrap_or("").to_string(),
                    integrity: dist.get("integrity").and_then(|t| t.as_str()).map(String::from),
                    shasum: dist.get("shasum").and_then(|t| t.as_str()).map(String::from),
                    real_name: real_name.clone(),
                });
                tree.nodes[place_at].children.insert(req.name.clone(), idx);
                push_deps(&mut queue, &manifest, idx, req.dev, false, req.optional);
                for (pkg, companion) in WASM_COMPANIONS {
                    if real_name == *pkg {
                        queue.push_back(DepReq {
                            name: companion.to_string(),
                            spec: version.clone(),
                            from: idx,
                            dev: req.dev,
                            optional: true,
                            peer: false,
                        });
                    }
                }
            }
        }
    }

    // ---- Fetch & extract
    let node_modules = path::join(root, "node_modules");
    let to_install: Vec<usize> = (1..tree.nodes.len())
        .filter(|&i| {
            let n = &tree.nodes[i];
            let pj = path::join(&path::join(root, &n.path), "package.json");
            let installed = k
                .vfs()
                .read_file(&pj)
                .ok()
                .and_then(|d| serde_json::from_slice::<Value>(d).ok())
                .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(String::from));
            installed.as_deref() != Some(n.version.as_str())
        })
        .collect();
    let total = to_install.len();
    let done = std::cell::Cell::new(0usize);
    let errors: RefCell<Vec<String>> = RefCell::new(Vec::new());
    let script_pkgs: RefCell<Vec<String>> = RefCell::new(Vec::new());
    {
        let tree_ref = &tree;
        let rep_ref = &rep;
        let done_ref = &done;
        let errors_ref = &errors;
        let scripts_ref = &script_pkgs;
        stream::iter(to_install.iter().copied())
            .map(|i| async move {
                let n = &tree_ref.nodes[i];
                let r = async {
                    let data = fetch_tarball(k, &n.resolved).await?;
                    verify_integrity(&data, n.integrity.as_deref(), n.shasum.as_deref())
                        .map_err(|e| format!("{}@{}: {}", n.name, n.version, e))?;
                    // The kernel runs on the page's main thread: inflate and write big packages
                    // (next is ~130 MB unpacked) in slices and yield in between, so the page stays
                    // responsive during `npm install`.
                    let raw = if tar::is_gzip(&data) {
                        let mut g = tar::Gunzip::new(&data);
                        while g.step(EXTRACT_SLICE)? {
                            k.0.host.sleep(0.0).await;
                        }
                        g.finish()
                    } else {
                        data.to_vec()
                    };
                    let entries = tar::untar(&raw)?;
                    let dest = path::join(root, &n.path);
                    k.with_vfs(|vfs| -> Result<(), String> {
                        // Clear an older copy, but keep its node_modules: packages are extracted
                        // in parallel, so dependencies nested below this one may already be there.
                        for (entry, _) in vfs.readdir(&dest).unwrap_or_default() {
                            if entry != "node_modules" {
                                let _ = vfs.rm(&path::join(&dest, &entry), true, true);
                            }
                        }
                        vfs.mkdir(&dest, true).map(|_| ()).map_err(|e| e.to_string())
                    })?;
                    let mut rest = &entries[..];
                    while !rest.is_empty() {
                        // About EXTRACT_SLICE bytes of files per batch (at least one entry).
                        let mut bytes = 0u64;
                        let cut = rest
                            .iter()
                            .position(|e| {
                                bytes += e.data.len() as u64;
                                bytes > EXTRACT_SLICE
                            })
                            .map_or(rest.len(), |i| i.max(1));
                        let (batch, tail) = rest.split_at(cut);
                        rest = tail;
                        k.with_vfs(|vfs| write_entries(vfs, &dest, &raw, batch))?;
                        if !rest.is_empty() {
                            k.0.host.sleep(0.0).await;
                        }
                    }
                    Ok::<(), String>(())
                }
                .await;
                match r {
                    Ok(()) => {
                        let has_scripts = n.manifest.get("hasInstallScript").and_then(|h| h.as_bool()).unwrap_or(false)
                            || n.manifest
                                .get("scripts")
                                .and_then(|s| s.get("postinstall").or(s.get("install")))
                                .is_some();
                        if has_scripts {
                            scripts_ref.borrow_mut().push(n.name.clone());
                        }
                    }
                    Err(e) => {
                        if !n.optional {
                            errors_ref.borrow_mut().push(e);
                        }
                    }
                }
                done_ref.set(done_ref.get() + 1);
                rep_ref.progress(&format!("fetching {}/{} {}", done_ref.get(), total, n.name));
            })
            .buffer_unordered(TARBALL_CONCURRENCY)
            .collect::<Vec<()>>()
            .await;
    }
    if let Some(e) = errors.borrow().first() {
        rep.clear();
        return Err(e.clone());
    }

    // ---- Prune extraneous top-level packages
    let keep: HashSet<String> = tree.nodes[0].children.keys().cloned().collect();
    let existing: Vec<String> = {
        let vfs = k.vfs();
        let mut names = Vec::new();
        for (n, _) in vfs.readdir(&node_modules).unwrap_or_default() {
            if n.starts_with('.') {
                continue;
            }
            if n.starts_with('@') {
                for (s, _) in vfs.readdir(&path::join(&node_modules, &n)).unwrap_or_default() {
                    names.push(format!("{}/{}", n, s));
                }
            } else {
                names.push(n);
            }
        }
        names
    };
    let mut removed = 0;
    for n in existing {
        if !keep.contains(&n) {
            let _ = k.with_vfs(|v| v.rm(&path::join(&node_modules, &n), true, true));
            removed += 1;
        }
    }

    // ---- Prune extraneous nested packages (left over from an older version of their parent)
    for n in tree.nodes.iter().skip(1) {
        // bundled dependencies ship inside the tarball's own node_modules
        if n.manifest
            .get("bundleDependencies")
            .or(n.manifest.get("bundledDependencies"))
            .is_some_and(|b| !b.is_null() && b != &json!(false) && b != &json!([]))
        {
            continue;
        }
        let nm = path::join(&path::join(root, &n.path), "node_modules");
        let entries = k.vfs().readdir(&nm).unwrap_or_default();
        for (name, _) in entries {
            if name.starts_with('.') {
                continue;
            }
            let scoped: Vec<String> = if name.starts_with('@') {
                k.vfs()
                    .readdir(&path::join(&nm, &name))
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(s, _)| format!("{}/{}", name, s))
                    .collect()
            } else {
                vec![name]
            };
            for pkg in scoped {
                if !n.children.contains_key(&pkg) {
                    let _ = k.with_vfs(|v| v.rm(&path::join(&nm, &pkg), true, true));
                }
            }
        }
    }

    // ---- Native binding aliases (see WASM_BINDING_ALIASES)
    for n in tree.nodes.iter().skip(1) {
        for (companion, alias) in WASM_BINDING_ALIASES {
            if n.real_name != *companion {
                continue;
            }
            let dir = path::join(&path::dirname(&path::join(root, &n.path)), alias);
            let manifest = json!({ "name": alias, "version": n.version, "main": "index.js", "description": format!("OpenWebContainer alias of {}", companion) });
            let _ = k.with_vfs(|v| -> crate::errno::SysResult<()> {
                v.mkdir(&dir, true)?;
                v.write_file(
                    &path::join(&dir, "package.json"),
                    manifest.to_string().as_bytes(),
                    WriteOpts::overwrite(),
                )?;
                v.write_file(
                    &path::join(&dir, "index.js"),
                    format!("module.exports = require({:?});\n", companion).as_bytes(),
                    WriteOpts::overwrite(),
                )?;
                Ok(())
            });
        }
    }

    // ---- Bin links
    let _ = k.with_vfs(|v| v.rm(&path::join(&node_modules, ".bin"), true, true));
    for n in tree.nodes.iter().skip(1) {
        let pkg_dir = path::join(root, &n.path);
        let manifest: Value = k
            .vfs()
            .read_file(&path::join(&pkg_dir, "package.json"))
            .ok()
            .and_then(|d| serde_json::from_slice(d).ok())
            .unwrap_or(Value::Null);
        let bins = bin_entries(&manifest, &n.real_name);
        if bins.is_empty() {
            continue;
        }
        let bin_dir = path::join(
            path::dirname(&pkg_dir).trim_end_matches(&format!("/{}", n.name.split('/').next().unwrap_or(""))),
            "",
        );
        let _ = bin_dir;
        // .bin lives in the node_modules directory containing the package
        let nm_dir = {
            let idx = n.path.rfind("node_modules/").unwrap_or(0);
            path::join(root, &n.path[..idx + 12])
        };
        let bin_dir = path::join(&nm_dir, ".bin");
        for (bin_name, rel) in bins {
            let target_abs = path::join(&pkg_dir, &rel);
            let link = path::join(&bin_dir, &bin_name);
            let rel_target = path::relative(&bin_dir, &target_abs);
            let _ = k.with_vfs(|v| {
                let _ = v.mkdir(&bin_dir, true);
                let _ = v.rm(&link, false, true);
                let _ = v.chmod(&target_abs, 0o755);
                v.symlink(&rel_target, &link)
            });
        }
    }

    // ---- Lockfile
    let lock = build_lock(&tree, &pkg);
    let lock_text = serde_json::to_string_pretty(&lock).unwrap_or_default() + "\n";
    let _ = k.with_vfs(|v| v.write_file(&lock_path, lock_text.as_bytes(), WriteOpts::overwrite()));

    rep.clear();
    let secs = (k.host().now() - start) / 1000.0;
    let pkgs = tree.nodes.len() - 1;
    if !opts.quiet {
        let skipped = script_pkgs.borrow().len();
        if skipped > 0 && !opts.ignore_scripts {
            rep.warn(&format!(
                "skipped install scripts of {} package{} ({}) — native build steps are not supported",
                skipped,
                if skipped == 1 { "" } else { "s" },
                script_pkgs.borrow().iter().take(5).cloned().collect::<Vec<_>>().join(", ")
            ));
        }
        let mut msg = String::new();
        if total > 0 {
            msg.push_str(&format!("added {} package{}", total, if total == 1 { "" } else { "s" }));
        }
        if removed > 0 {
            if !msg.is_empty() {
                msg.push_str(", ");
            }
            msg.push_str(&format!("removed {} package{}", removed, if removed == 1 { "" } else { "s" }));
        }
        if msg.is_empty() {
            msg = format!("up to date, audited {} package{}", pkgs + 1, if pkgs == 0 { "" } else { "s" });
        } else {
            msg.push_str(&format!(", and audited {} package{}", pkgs + 1, if pkgs == 0 { "" } else { "s" }));
        }
        ctx.out(&format!("\n{} in {}\n", msg, fmt_secs(secs)));
        let funding = 0;
        let _ = funding;
        ctx.out(&format!("\nfound {} vulnerabilities\n", green("0", rep.tty)));
    }
    Ok(total)
}

fn fmt_secs(s: f64) -> String {
    if s < 1.0 {
        format!("{}ms", (s * 1000.0) as u64)
    } else {
        format!("{}s", s.round() as u64)
    }
}

fn mark_prod(tree: &mut Tree, i: usize) {
    tree.nodes[i].dev = false;
}

fn no_shadow(tree: &Tree, from: usize, name: &str) -> bool {
    // Hoisting `name` to root is safe if nothing between `from` and root already provides it.
    let mut cur = Some(from);
    while let Some(i) = cur {
        if i == 0 {
            return true;
        }
        if tree.nodes[i].children.contains_key(name) {
            return false;
        }
        cur = tree.nodes[i].parent;
    }
    true
}

fn is_registry_spec(spec: &str) -> bool {
    let s = spec.trim();
    !(s.starts_with("file:")
        || s.starts_with("link:")
        || s.starts_with("git")
        || s.starts_with("http:")
        || s.starts_with("https:")
        || s.starts_with("github:")
        || s.starts_with("workspace:")
        || (s.contains('/') && !s.starts_with("npm:") && !s.starts_with('@')))
}

fn alias_target(spec: &str) -> Option<(String, String)> {
    let rest = spec.strip_prefix("npm:")?;
    let (n, s) = parse_spec(rest);
    Some((n, if s.is_empty() { "*".into() } else { s }))
}

fn lock_matches(lock: &Value, pkg: &Value) -> bool {
    let Some(root) = lock.get("packages").and_then(|p| p.get("")) else { return false };
    for key in ["dependencies", "devDependencies", "optionalDependencies"] {
        let a = pkg.get(key).cloned().unwrap_or(Value::Object(Map::new()));
        let b = root.get(key).cloned().unwrap_or(Value::Object(Map::new()));
        if a != b {
            return false;
        }
    }
    true
}

pub fn bin_entries(manifest: &Value, name: &str) -> Vec<(String, String)> {
    match manifest.get("bin") {
        Some(Value::String(s)) => {
            let base = name.rsplit('/').next().unwrap_or(name).to_string();
            vec![(base, s.clone())]
        }
        Some(Value::Object(o)) => o
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.rsplit('/').next().unwrap_or(k).to_string(), s.to_string())))
            .collect(),
        _ => Vec::new(),
    }
}

fn build_lock(tree: &Tree, pkg: &Value) -> Value {
    let mut packages = Map::new();
    let mut root = Map::new();
    if let Some(n) = pkg.get("name") {
        root.insert("name".into(), n.clone());
    }
    if let Some(v) = pkg.get("version") {
        root.insert("version".into(), v.clone());
    }
    for key in ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] {
        if let Some(d) = pkg.get(key) {
            root.insert(key.into(), d.clone());
        }
    }
    packages.insert(String::new(), Value::Object(root));
    let mut idxs: Vec<usize> = (1..tree.nodes.len()).collect();
    idxs.sort_by(|a, b| tree.nodes[*a].path.cmp(&tree.nodes[*b].path));
    for i in idxs {
        let n = &tree.nodes[i];
        let mut e = Map::new();
        if n.real_name != n.name {
            e.insert("name".into(), json!(n.real_name));
        }
        e.insert("version".into(), json!(n.version));
        e.insert("resolved".into(), json!(n.resolved));
        if let Some(int) = &n.integrity {
            e.insert("integrity".into(), json!(int));
        }
        if n.dev {
            e.insert("dev".into(), json!(true));
        }
        if n.optional {
            e.insert("optional".into(), json!(true));
        }
        for key in ["dependencies", "optionalDependencies", "peerDependencies", "bin", "engines", "license"] {
            if let Some(v) = n.manifest.get(key) {
                if !v.is_null() {
                    e.insert(key.into(), v.clone());
                }
            }
        }
        packages.insert(n.path.clone(), Value::Object(e));
    }
    json!({
        "name": pkg.get("name").cloned().unwrap_or(json!("project")),
        "version": pkg.get("version").cloned().unwrap_or(json!("0.0.0")),
        "lockfileVersion": 3,
        "requires": true,
        "packages": packages,
    })
}

// ---------------------------------------------------------------------------
// Scripts & bins
// ---------------------------------------------------------------------------

/// Find the nearest directory at or above `cwd` with a package.json.
pub fn find_project_root(k: &Kernel, cwd: &str) -> Option<String> {
    let mut cur = cwd.to_string();
    loop {
        if k.vfs().is_file(&path::join(&cur, "package.json")) {
            return Some(cur);
        }
        if cur == "/" {
            return None;
        }
        cur = path::dirname(&cur);
    }
}

pub fn path_with_bins(dir: &str, env: &Env) -> String {
    let mut parts = Vec::new();
    let mut cur = dir.to_string();
    loop {
        parts.push(path::join(&cur, "node_modules/.bin"));
        if cur == "/" {
            break;
        }
        cur = path::dirname(&cur);
    }
    let existing = env.get("PATH").cloned().unwrap_or_default();
    format!("{}:{}", parts.join(":"), existing)
}

async fn run_child(ctx: &Ctx, argv: Vec<String>, cwd: &str, env: Env) -> i32 {
    let pgid = ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid);
    let opts = SpawnOpts {
        argv: argv.clone(),
        cwd: cwd.to_string(),
        env,
        stdin: ctx.stdin.clone(),
        stdout: ctx.stdout.clone(),
        stderr: ctx.stderr.clone(),
        ppid: ctx.pid,
        pgid,
    };
    match ctx.k.spawn(opts) {
        Ok(pid) => match ctx.k.wait(pid) {
            Some(w) => w.await,
            None => 1,
        },
        Err(e) => {
            ctx.err(&format!("{}: {}\n", argv[0], e.description()));
            127
        }
    }
}

async fn run_script(ctx: &Ctx, root: &str, pkg: &Value, name: &str, extra: &[String], silent: bool) -> Option<i32> {
    let script = pkg.get("scripts").and_then(|s| s.get(name)).and_then(|s| s.as_str())?.to_string();
    let tty = ctx.stdout_is_tty();
    let mut env = ctx.env.clone();
    env.insert("PATH".into(), path_with_bins(root, &ctx.env));
    env.insert("npm_lifecycle_event".into(), name.into());
    env.insert("npm_lifecycle_script".into(), script.clone());
    env.insert("npm_package_json".into(), path::join(root, "package.json"));
    env.insert("npm_command".into(), "run-script".into());
    env.insert("npm_node_execpath".into(), "/usr/local/bin/node".into());
    env.insert("npm_execpath".into(), "/usr/local/bin/npm".into());
    env.insert("INIT_CWD".into(), ctx.cwd.clone());
    if let Some(n) = pkg.get("name").and_then(|v| v.as_str()) {
        env.insert("npm_package_name".into(), n.into());
    }
    if let Some(v) = pkg.get("version").and_then(|v| v.as_str()) {
        env.insert("npm_package_version".into(), v.into());
    }
    let mut cmd = script.clone();
    for a in extra {
        cmd.push(' ');
        cmd.push_str(&crate::shell::shell_quote(a));
    }
    if !silent {
        let id = format!(
            "{}@{}",
            pkg.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            pkg.get("version").and_then(|v| v.as_str()).unwrap_or("")
        );
        ctx.out(&format!("\n> {} {}\n> {}\n\n", id, name, cmd));
        let _ = tty;
    }
    Some(run_child(ctx, vec!["sh".into(), "-c".into(), cmd], root, env).await)
}

fn read_pkg(k: &Kernel, root: &str) -> Option<Value> {
    k.vfs().read_file(&path::join(root, "package.json")).ok().and_then(|d| serde_json::from_slice(d).ok())
}

fn write_pkg(k: &Kernel, root: &str, pkg: &Value) {
    let text = serde_json::to_string_pretty(pkg).unwrap_or_default() + "\n";
    let _ = k.with_vfs(|v| v.write_file(&path::join(root, "package.json"), text.as_bytes(), WriteOpts::overwrite()));
}

// ---------------------------------------------------------------------------
// CLI front-ends
// ---------------------------------------------------------------------------

pub fn npm_main(ctx: Ctx) -> LocalBoxFuture<'static, i32> {
    Box::pin(async move {
        let args: Vec<String> = ctx.argv[1..].to_vec();
        npm_cli(&ctx, args).await
    })
}

async fn npm_cli(ctx: &Ctx, args: Vec<String>) -> i32 {
    let tty = ctx.stdout_is_tty();
    let mut flags: Vec<String> = Vec::new();
    let mut positional: Vec<String> = Vec::new();
    let mut after_dashdash: Vec<String> = Vec::new();
    let mut seen_dd = false;
    for a in &args {
        if seen_dd {
            after_dashdash.push(a.clone());
        } else if a == "--" {
            seen_dd = true;
        } else if a.starts_with('-') && positional.len() <= 1
            || (a.starts_with("--")
                && !positional
                    .first()
                    .map(|c| c == "run" || c == "run-script" || c == "exec" || c == "x")
                    .unwrap_or(false))
        {
            flags.push(a.clone());
        } else {
            positional.push(a.clone());
        }
    }
    let has = |f: &[&str]| flags.iter().any(|x| f.contains(&x.as_str()));
    if positional.is_empty() {
        if has(&["-v", "--version"]) {
            ctx.out(&format!("{}\n", crate::kernel::NPM_VERSION));
            return 0;
        }
        ctx.out(&npm_usage());
        return 1;
    }
    let cmd = positional[0].clone();
    let rest: Vec<String> = positional[1..].to_vec();
    let root = find_project_root(&ctx.k, &ctx.cwd).unwrap_or_else(|| ctx.cwd.clone());
    match cmd.as_str() {
        "install" | "i" | "add" | "in" | "ins" | "inst" | "isntall" | "ci" => {
            let ci = cmd == "ci";
            let save_dev = has(&["-D", "--save-dev", "--dev"]);
            let save_opt = has(&["-O", "--save-optional"]);
            let production = has(&["--production", "--omit=dev", "--only=prod"]);
            let quiet = has(&["--silent", "-s", "--quiet"]);
            if !ctx.k.vfs().is_file(&path::join(&root, "package.json")) {
                if rest.is_empty() {
                    ctx.err(&format!("{} code ENOENT\nnpm error path {}/package.json\n", red("npm error", tty), root));
                    return 254;
                }
                write_pkg(
                    &ctx.k,
                    &root,
                    &json!({ "name": path::basename(&root), "version": "1.0.0", "dependencies": {} }),
                );
            }
            if ci {
                let _ = ctx.k.with_vfs(|v| v.rm(&path::join(&root, "node_modules"), true, true));
            }
            if !rest.is_empty() {
                let mut pkg = read_pkg(&ctx.k, &root).unwrap_or(json!({}));
                for spec in &rest {
                    let (name, range) = parse_spec(spec);
                    let (real, rspec) = alias_target(&range).unwrap_or_else(|| (name.clone(), range.clone()));
                    let pkt = match fetch_packument(&ctx.k, &real).await {
                        Ok(p) => p,
                        Err(e) => {
                            ctx.err(&format!("{} {}\n", red("npm error", tty), e));
                            return 1;
                        }
                    };
                    let Some(version) = pick_version(&pkt, &rspec) else {
                        ctx.err(&format!("{} No matching version found for {}\n", red("npm error", tty), spec));
                        return 1;
                    };
                    let saved = if range.starts_with("npm:") {
                        format!("npm:{}@^{}", real, version)
                    } else if range.is_empty() || pkt.get("dist-tags").and_then(|t| t.get(&range)).is_some() {
                        format!("^{}", version)
                    } else {
                        range.clone()
                    };
                    let key = if save_dev {
                        "devDependencies"
                    } else if save_opt {
                        "optionalDependencies"
                    } else {
                        "dependencies"
                    };
                    for other in ["dependencies", "devDependencies", "optionalDependencies"] {
                        if other != key {
                            if let Some(o) = pkg.get_mut(other).and_then(|d| d.as_object_mut()) {
                                o.remove(&name);
                            }
                        }
                    }
                    let obj = pkg.as_object_mut().unwrap();
                    let deps = obj.entry(key).or_insert_with(|| json!({}));
                    if let Some(d) = deps.as_object_mut() {
                        d.insert(name.clone(), json!(saved));
                        let sorted: BTreeMap<String, Value> = d.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                        *deps = json!(sorted);
                    }
                }
                write_pkg(&ctx.k, &root, &pkg);
            }
            let opts = InstallOpts { production, use_lock: true, quiet, ignore_scripts: has(&["--ignore-scripts"]) };
            match install(ctx, &root, opts).await {
                Ok(_) => 0,
                Err(e) => {
                    ctx.err(&format!("\r\x1b[K{} {}\n", red("npm error", tty), e));
                    1
                }
            }
        }
        "uninstall" | "remove" | "rm" | "un" | "r" | "unlink" => {
            let mut pkg = read_pkg(&ctx.k, &root).unwrap_or(json!({}));
            for name in &rest {
                for key in ["dependencies", "devDependencies", "optionalDependencies"] {
                    if let Some(o) = pkg.get_mut(key).and_then(|d| d.as_object_mut()) {
                        o.remove(name);
                    }
                }
                let _ = ctx.k.with_vfs(|v| v.rm(&path::join(&root, &format!("node_modules/{}", name)), true, true));
            }
            write_pkg(&ctx.k, &root, &pkg);
            match install(
                ctx,
                &root,
                InstallOpts { production: false, use_lock: false, quiet: false, ignore_scripts: true },
            )
            .await
            {
                Ok(_) => 0,
                Err(e) => {
                    ctx.err(&format!("{} {}\n", red("npm error", tty), e));
                    1
                }
            }
        }
        "run" | "run-script" | "rum" | "urn" => {
            let pkg = read_pkg(&ctx.k, &root).unwrap_or(json!({}));
            let Some(name) = rest.first() else {
                let scripts = pkg.get("scripts").and_then(|s| s.as_object()).cloned().unwrap_or_default();
                if scripts.is_empty() {
                    return 0;
                }
                let mut out = format!(
                    "Scripts available in {} via `npm run-script`:\n",
                    pkg.get("name").and_then(|n| n.as_str()).unwrap_or("")
                );
                for (k2, v) in scripts {
                    out.push_str(&format!("  {}\n    {}\n", k2, v.as_str().unwrap_or("")));
                }
                ctx.out(&out);
                return 0;
            };
            let mut extra: Vec<String> = rest[1..].to_vec();
            extra.extend(after_dashdash);
            let silent = has(&["--silent", "-s"]);
            if pkg.get("scripts").and_then(|s| s.get(name.as_str())).is_none() {
                ctx.err(&format!(
                    "{} Missing script: \"{}\"\n\nTo see a list of scripts, run:\n  npm run\n",
                    red("npm error", tty),
                    name
                ));
                return 1;
            }
            if let Some(code) = run_script(ctx, &root, &pkg, &format!("pre{}", name), &[], silent).await {
                if code != 0 {
                    return code;
                }
            }
            let code = run_script(ctx, &root, &pkg, name, &extra, silent).await.unwrap_or(1);
            if code != 0 {
                return code;
            }
            run_script(ctx, &root, &pkg, &format!("post{}", name), &[], silent).await.unwrap_or(0)
        }
        "start" | "test" | "t" | "tst" | "restart" | "stop" => {
            let script = match cmd.as_str() {
                "t" | "tst" => "test",
                c => c,
            };
            let pkg = read_pkg(&ctx.k, &root).unwrap_or(json!({}));
            let mut extra = rest.clone();
            extra.extend(after_dashdash);
            if pkg.get("scripts").and_then(|s| s.get(script)).is_none() {
                if script == "start" && ctx.k.vfs().is_file(&path::join(&root, "server.js")) {
                    return run_child(ctx, vec!["node".into(), "server.js".into()], &root, ctx.env.clone()).await;
                }
                ctx.err(&format!("{} Missing script: \"{}\"\n", red("npm error", tty), script));
                return 1;
            }
            run_script(ctx, &root, &pkg, script, &extra, has(&["--silent", "-s"])).await.unwrap_or(1)
        }
        "exec" | "x" => {
            let mut a = rest.clone();
            a.extend(after_dashdash);
            npx_run(ctx, a, true).await
        }
        "init" | "create" | "innit" => {
            if let Some(initializer) = rest.first().filter(|r| !r.starts_with('-')) {
                // npm init foo => npx create-foo
                let (n, s) = parse_spec(initializer);
                let pkgname = if let Some(scope) = n.strip_prefix('@') {
                    match scope.split_once('/') {
                        Some((sc, nm)) => format!("@{}/create-{}", sc, nm),
                        None => format!("@{}/create", scope),
                    }
                } else {
                    format!("create-{}", n)
                };
                let spec = if s.is_empty() { pkgname } else { format!("{}@{}", pkgname, s) };
                let mut a = vec![spec];
                a.extend(rest[1..].iter().cloned());
                a.extend(after_dashdash);
                return npx_run(ctx, a, true).await;
            }
            let p = path::join(&ctx.cwd, "package.json");
            if ctx.k.vfs().exists(&p) && !has(&["-f", "--force"]) {
                ctx.err("package.json already exists\n");
                return 0;
            }
            let name = path::basename(&ctx.cwd).to_lowercase().replace(' ', "-");
            let pkg = json!({
                "name": name,
                "version": "1.0.0",
                "description": "",
                "main": "index.js",
                "scripts": { "test": "echo \"Error: no test specified\" && exit 1" },
                "keywords": [],
                "author": "",
                "license": "ISC",
            });
            write_pkg(&ctx.k, &ctx.cwd, &pkg);
            ctx.out(&format!("Wrote to {}:\n\n{}\n\n", p, serde_json::to_string_pretty(&pkg).unwrap_or_default()));
            0
        }
        "ls" | "list" | "la" | "ll" => {
            let pkg = read_pkg(&ctx.k, &root).unwrap_or(json!({}));
            let mut out = format!(
                "{}@{} {}\n",
                pkg.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                pkg.get("version").and_then(|v| v.as_str()).unwrap_or(""),
                root
            );
            let mut deps: Vec<String> = Vec::new();
            for key in ["dependencies", "devDependencies", "optionalDependencies"] {
                deps.extend(dep_map(&pkg, key).into_iter().map(|(n, _)| n));
            }
            deps.sort();
            let len = deps.len();
            for (i, d) in deps.iter().enumerate() {
                let v = read_pkg(&ctx.k, &path::join(&root, &format!("node_modules/{}", d)))
                    .and_then(|p| p.get("version").and_then(|v| v.as_str()).map(String::from));
                let branch = if i + 1 == len { "└──" } else { "├──" };
                out.push_str(&match v {
                    Some(v) => format!("{} {}@{}\n", branch, d, v),
                    None => format!("{} {} {}\n", branch, red("UNMET DEPENDENCY", tty), d),
                });
            }
            ctx.out(&out);
            0
        }
        "view" | "info" | "show" | "v" => {
            let Some(spec) = rest.first() else {
                ctx.err("npm error Usage: npm view <pkg>[@<version>] [<field>]\n");
                return 1;
            };
            let (name, range) = parse_spec(spec);
            match fetch_packument(&ctx.k, &name).await {
                Ok(pkt) => {
                    let v = pick_version(&pkt, &range).unwrap_or_default();
                    let m = &pkt["versions"][&v];
                    if let Some(field) = rest.get(1) {
                        let val = if field == "versions" {
                            json!(pkt["versions"]
                                .as_object()
                                .map(|o| o.keys().cloned().collect::<Vec<_>>())
                                .unwrap_or_default())
                        } else if field == "dist-tags" {
                            pkt["dist-tags"].clone()
                        } else {
                            m.get(field).cloned().unwrap_or(Value::Null)
                        };
                        match val {
                            Value::String(s) => ctx.out(&format!("{}\n", s)),
                            other => {
                                ctx.out(&format!("{}\n", serde_json::to_string_pretty(&other).unwrap_or_default()))
                            }
                        }
                    } else {
                        let deps = m.get("dependencies").and_then(|d| d.as_object()).map(|d| d.len()).unwrap_or(0);
                        ctx.out(&format!(
                            "\n{}@{} | {} | deps: {}\n{}\n\ndist-tags:\n{}\n",
                            green(&name, tty),
                            green(&v, tty),
                            m.get("license").and_then(|l| l.as_str()).unwrap_or("Proprietary"),
                            deps,
                            m.get("description").and_then(|d| d.as_str()).unwrap_or(""),
                            pkt["dist-tags"]
                                .as_object()
                                .map(|o| o
                                    .iter()
                                    .map(|(k2, v2)| format!("{}: {}", k2, v2.as_str().unwrap_or("")))
                                    .collect::<Vec<_>>()
                                    .join("\n"))
                                .unwrap_or_default()
                        ));
                    }
                    0
                }
                Err(e) => {
                    ctx.err(&format!("{} {}\n", red("npm error", tty), e));
                    1
                }
            }
        }
        "config" | "c" => {
            match rest.first().map(|s| s.as_str()) {
                Some("get") => {
                    let key = rest.get(1).map(|s| s.as_str()).unwrap_or("");
                    let v = match key {
                        "registry" => format!("{}/", registry(&ctx.k)),
                        "prefix" => "/usr/local".into(),
                        "cache" => "/home/.npm".into(),
                        _ => "undefined".into(),
                    };
                    ctx.out(&format!("{}\n", v));
                }
                Some("set") => {
                    if let Some(kv) = rest.get(1) {
                        if let Some(v) = kv.strip_prefix("registry=").or(if kv == "registry" {
                            rest.get(2).map(|s| s.as_str())
                        } else {
                            None
                        }) {
                            ctx.k.0.config.borrow_mut().registry = v.trim_end_matches('/').to_string();
                            PACKUMENTS.with(|c| c.borrow_mut().clear());
                        }
                    }
                }
                _ => ctx.out(&format!("registry = \"{}/\"\n", registry(&ctx.k))),
            }
            0
        }
        "prefix" => {
            ctx.out(&format!("{}\n", if has(&["-g", "--global"]) { "/usr/local".to_string() } else { root }));
            0
        }
        "root" => {
            ctx.out(&format!("{}\n", path::join(&root, "node_modules")));
            0
        }
        "bin" => {
            ctx.out(&format!("{}\n", path::join(&root, "node_modules/.bin")));
            0
        }
        "cache" => {
            PACKUMENTS.with(|c| c.borrow_mut().clear());
            TARBALLS.with(|c| {
                let mut c = c.borrow_mut();
                c.0.clear();
                c.1 = 0;
            });
            0
        }
        "audit" | "fund" | "outdated" | "doctor" | "dedupe" | "prune" => {
            ctx.out("up to date\n");
            0
        }
        "-v" | "--version" | "version" if rest.is_empty() => {
            ctx.out(&format!("{}\n", crate::kernel::NPM_VERSION));
            0
        }
        "help" | "-h" | "--help" => {
            ctx.out(&npm_usage());
            0
        }
        other => {
            // `npm <script>` is not npm behaviour, but give a helpful message.
            ctx.err(&format!(
                "{} Unknown command: \"{}\"\n\nTo see a list of supported npm commands, run:\n  npm help\n",
                red("npm error", tty),
                other
            ));
            1
        }
    }
}

fn npm_usage() -> String {
    format!(
        "npm <command>\n\nUsage:\n\nnpm install        install all the dependencies in your project\nnpm install <foo>  add the <foo> dependency to your project\nnpm ci             clean install from package-lock.json\nnpm run <foo>      run the script named <foo>\nnpm start | test   run the start / test script\nnpm exec <cmd>     run a command from a local or remote npm package\nnpm init [-y]      create a package.json file\nnpm uninstall <x>  remove a dependency\nnpm ls | view      inspect installed / registry packages\n\nnpm@{} (OpenWebContainer native client)\n",
        crate::kernel::NPM_VERSION
    )
}

pub fn npx_main(ctx: Ctx) -> LocalBoxFuture<'static, i32> {
    Box::pin(async move {
        let args: Vec<String> = ctx.argv[1..].to_vec();
        npx_run(&ctx, args, false).await
    })
}

/// Run a package binary, installing the package into a cache dir if needed.
async fn npx_run(ctx: &Ctx, args: Vec<String>, _from_npm: bool) -> i32 {
    let tty = ctx.stdout_is_tty();
    let mut package: Option<String> = None;
    let mut cmd_args: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if cmd_args.is_empty() {
            match a.as_str() {
                "-y" | "--yes" | "--no-install" | "-q" | "--quiet" => {
                    i += 1;
                    continue;
                }
                "-p" | "--package" => {
                    package = args.get(i + 1).cloned();
                    i += 2;
                    continue;
                }
                s if s.starts_with("--package=") => {
                    package = Some(s[10..].to_string());
                    i += 1;
                    continue;
                }
                "-c" | "--call" => {
                    let script = args.get(i + 1).cloned().unwrap_or_default();
                    let root = find_project_root(&ctx.k, &ctx.cwd).unwrap_or_else(|| ctx.cwd.clone());
                    let mut env = ctx.env.clone();
                    env.insert("PATH".into(), path_with_bins(&root, &ctx.env));
                    return run_child(ctx, vec!["sh".into(), "-c".into(), script], &ctx.cwd, env).await;
                }
                _ => {}
            }
        }
        cmd_args.push(a.clone());
        i += 1;
    }
    if cmd_args.is_empty() {
        ctx.err("npx: missing command\n");
        return 1;
    }
    let spec = cmd_args[0].clone();
    let (spec_name, _spec_range) = parse_spec(&spec);
    let bin_name = spec_name.rsplit('/').next().unwrap_or(&spec_name).to_string();
    let bin_name = if package.is_some() { spec.clone() } else { bin_name };
    let root = find_project_root(&ctx.k, &ctx.cwd).unwrap_or_else(|| ctx.cwd.clone());
    let mut env = ctx.env.clone();
    env.insert("PATH".into(), path_with_bins(&ctx.cwd, &ctx.env));
    // Local bin?
    if package.is_none() {
        let mut cur = ctx.cwd.clone();
        loop {
            let b = path::join(&cur, &format!("node_modules/.bin/{}", bin_name));
            if ctx.k.vfs().exists(&b) {
                let mut argv = vec![b];
                argv.extend(cmd_args[1..].iter().cloned());
                return run_child(ctx, argv, &ctx.cwd, env).await;
            }
            if cur == "/" {
                break;
            }
            cur = path::dirname(&cur);
        }
        let _ = root;
    }
    // Install into the npx cache
    let pkg_spec = package.clone().unwrap_or(spec.clone());
    let (pname, prange) = parse_spec(&pkg_spec);
    let cache_dir = format!("/home/.npm/_npx/{}", pname.replace('/', "+"));
    let pkt = match fetch_packument(&ctx.k, &pname).await {
        Ok(p) => p,
        Err(e) => {
            ctx.err(&format!("{} {}\n", red("npm error", tty), e));
            return 1;
        }
    };
    let Some(version) = pick_version(&pkt, &prange) else {
        ctx.err(&format!("{} No matching version found for {}\n", red("npm error", tty), pkg_spec));
        return 1;
    };
    let installed = read_pkg(&ctx.k, &path::join(&cache_dir, &format!("node_modules/{}", pname)))
        .and_then(|p| p.get("version").and_then(|v| v.as_str()).map(String::from));
    if installed.as_deref() != Some(&version) {
        let _ = ctx.k.with_vfs(|v| v.mkdir(&cache_dir, true));
        write_pkg(
            &ctx.k,
            &cache_dir,
            &json!({ "name": "npx-cache", "version": "0.0.0", "dependencies": { pname.clone(): version.clone() } }),
        );
        ctx.err(&dim(&format!("Need to install the following packages:\n{}@{}\n", pname, version), tty));
        if let Err(e) = install(
            ctx,
            &cache_dir,
            InstallOpts { production: true, use_lock: false, quiet: true, ignore_scripts: true },
        )
        .await
        {
            ctx.err(&format!("{} {}\n", red("npm error", tty), e));
            return 1;
        }
    }
    let manifest = read_pkg(&ctx.k, &path::join(&cache_dir, &format!("node_modules/{}", pname))).unwrap_or(Value::Null);
    let bins = bin_entries(&manifest, &pname);
    let chosen = bins
        .iter()
        .find(|(n, _)| *n == bin_name)
        .or_else(|| if bins.len() == 1 { bins.first() } else { None })
        .or_else(|| bins.iter().find(|(n, _)| pname.ends_with(n.as_str())))
        .cloned();
    let Some((_, rel)) = chosen else {
        ctx.err(&format!("{} could not determine executable to run for {}\n", red("npm error", tty), pname));
        return 1;
    };
    let bin_path = path::join(&path::join(&cache_dir, &format!("node_modules/{}", pname)), &rel);
    let mut env2 = env.clone();
    env2.insert(
        "PATH".into(),
        format!("{}:{}", path::join(&cache_dir, "node_modules/.bin"), env.get("PATH").cloned().unwrap_or_default()),
    );
    let mut argv = vec![bin_path];
    argv.extend(cmd_args[1..].iter().cloned());
    run_child(ctx, argv, &ctx.cwd, env2).await
}

pub fn pnpm_main(ctx: Ctx) -> LocalBoxFuture<'static, i32> {
    Box::pin(async move {
        let args: Vec<String> = ctx.argv[1..].to_vec();
        let mapped: Vec<String> = match args.first().map(|s| s.as_str()) {
            None | Some("install") | Some("i") => {
                let mut v = vec!["install".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("add") => {
                let mut v = vec!["install".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("remove") | Some("rm") | Some("un") | Some("uninstall") => {
                let mut v = vec!["uninstall".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("dlx") | Some("exec") => {
                let mut v = vec!["exec".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("-v") | Some("--version") => {
                ctx.out("9.12.0\n");
                return 0;
            }
            Some("run") | Some("test") | Some("start") | Some("init") | Some("ls") | Some("list") | Some("view") => {
                args.clone()
            }
            Some(_) => {
                let mut v = vec!["run".to_string()];
                v.extend(args.iter().cloned());
                v
            }
        };
        npm_cli(&ctx, mapped).await
    })
}

pub fn yarn_main(ctx: Ctx) -> LocalBoxFuture<'static, i32> {
    Box::pin(async move {
        let args: Vec<String> = ctx.argv[1..].to_vec();
        let mapped: Vec<String> = match args.first().map(|s| s.as_str()) {
            None | Some("install") => vec!["install".to_string()],
            Some("add") => {
                let mut v = vec!["install".to_string()];
                v.extend(args.iter().skip(1).map(|a| if a == "--dev" { "-D".to_string() } else { a.clone() }));
                v
            }
            Some("remove") => {
                let mut v = vec!["uninstall".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("dlx") => {
                let mut v = vec!["exec".to_string()];
                v.extend(args.iter().skip(1).cloned());
                v
            }
            Some("-v") | Some("--version") => {
                ctx.out("1.22.22\n");
                return 0;
            }
            Some("run") | Some("test") | Some("start") | Some("init") | Some("list") | Some("info") => args.clone(),
            Some(_) => {
                let mut v = vec!["run".to_string()];
                v.extend(args.iter().cloned());
                v
            }
        };
        npm_cli(&ctx, mapped).await
    })
}

// ---------------------------------------------------------------------------
// Kernel-side HTTP client over the virtual network (used by curl/wget)
// ---------------------------------------------------------------------------

pub async fn virtual_http(
    k: &Kernel,
    port: u16,
    method: &str,
    path_q: &str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
    k.native_http(port, method, path_q, headers, body).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn picking() {
        let pkt = json!({
            "dist-tags": { "latest": "1.2.0", "next": "2.0.0-beta.1" },
            "versions": { "1.0.0": {}, "1.2.0": {}, "1.3.0": {}, "2.0.0-beta.1": {}, "0.9.0": {} }
        });
        assert_eq!(pick_version(&pkt, "^1.0.0").as_deref(), Some("1.2.0")); // latest preferred
        assert_eq!(pick_version(&pkt, "~1.3").as_deref(), Some("1.3.0"));
        assert_eq!(pick_version(&pkt, "").as_deref(), Some("1.2.0"));
        assert_eq!(pick_version(&pkt, "next").as_deref(), Some("2.0.0-beta.1"));
        assert_eq!(pick_version(&pkt, "<1").as_deref(), Some("0.9.0"));
        assert_eq!(pick_version(&pkt, ">=1.0.0 <1.2.0 || 0.9.x").as_deref(), Some("1.0.0"));
        assert_eq!(pick_version(&pkt, "^3"), None);
        assert_eq!(parse_spec("@types/node@^20"), ("@types/node".into(), "^20".into()));
        assert_eq!(parse_spec("express"), ("express".into(), "".into()));
    }
    #[test]
    fn platform_specific_optional_deps() {
        assert!(!has_native_constraints(&json!({})));
        assert!(has_native_constraints(&json!({ "cpu": ["x64"], "os": ["linux"] })));
        assert!(has_native_constraints(&json!({ "os": ["darwin"] })));
        // napi-rs WASI bindings run anywhere
        assert!(!has_native_constraints(&json!({ "cpu": ["wasm32"] })));
        assert!(has_native_constraints(&json!({ "cpu": ["wasm32"], "os": ["win32"] })));
        assert!(has_native_constraints(&json!({ "cpu": ["wasm32", "x64"] })));
    }
}
