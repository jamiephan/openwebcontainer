//! Node.js module resolution (CommonJS `require.resolve` + ESM `import` resolution)
//! implemented over the virtual filesystem.
//!
//! Supports: relative/absolute specifiers with extension & index probing, `node_modules`
//! lookup up the directory chain, scoped packages, `package.json` `main`, `exports`
//! (string / array / conditions / subpaths / `*` patterns), `imports` (`#internal`),
//! package self-reference, and symlink realpath'ing.

use crate::path;
use crate::vfs::{FileType, Vfs};
use serde::Serialize;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Require,
    Import,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Builtin,
    Commonjs,
    Module,
    Json,
    Wasm,
    Addon,
    /// `.js` without a `type` field: CommonJS for `require`, syntax-detected for `import`.
    Ambiguous,
}

#[derive(Debug, Clone, Serialize)]
pub struct Resolved {
    /// Absolute real path, or the builtin name (without `node:`) for builtins.
    pub path: String,
    pub format: Format,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolveError {
    pub code: &'static str,
    pub message: String,
}

pub const BUILTINS: &[&str] = &[
    "assert",
    "assert/strict",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "dns/promises",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "inspector/promises",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "readline/promises",
    "repl",
    "stream",
    "stream/consumers",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
    "test",
    "sqlite",
    "sea",
    "ffi",
    "test/reporters",
];

/// TypeScript sources whose types Node (23.6+) strips before running; declaration files excluded.
pub fn is_typescript(file: &str) -> bool {
    [".ts", ".mts", ".cts"].iter().any(|e| file.ends_with(e))
        && ![".d.ts", ".d.mts", ".d.cts"].iter().any(|e| file.ends_with(e))
}

pub fn is_builtin(spec: &str) -> Option<String> {
    if let Some(rest) = spec.strip_prefix("node:") {
        return Some(rest.to_string());
    }
    // node:-only builtins (Node 26: test, test/reporters, sqlite, sea, ffi)
    if BUILTINS.contains(&spec) && !matches!(spec, "test" | "test/reporters" | "sqlite" | "sea" | "ffi") {
        return Some(spec.to_string());
    }
    None
}

type PkgCache = HashMap<String, (f64, Option<Rc<Value>>)>;

#[derive(Default)]
pub struct Resolver {
    pkg_cache: RefCell<PkgCache>,
}

const CJS_EXTS: &[&str] = &[".js", ".json", ".node", ".cjs", ".mjs"];

fn not_found(spec: &str, from: &str) -> ResolveError {
    ResolveError { code: "MODULE_NOT_FOUND", message: format!("Cannot find module '{}' imported from {}", spec, from) }
}

impl Resolver {
    pub fn new() -> Self {
        Self::default()
    }

    /// Read & cache a package.json (keyed by path, invalidated by mtime).
    pub fn read_pkg(&self, vfs: &Vfs, pkg_json: &str) -> Option<Rc<Value>> {
        let st = vfs.stat(pkg_json).ok()?;
        if st.file_type != FileType::File {
            return None;
        }
        if let Some((mtime, v)) = self.pkg_cache.borrow().get(pkg_json) {
            if *mtime == st.mtime_ms {
                return v.clone();
            }
        }
        let parsed = vfs.read_file(pkg_json).ok().and_then(|d| serde_json::from_slice::<Value>(d).ok()).map(Rc::new);
        self.pkg_cache.borrow_mut().insert(pkg_json.to_string(), (st.mtime_ms, parsed.clone()));
        parsed
    }

    /// Find the nearest package.json at or above `dir`. Returns (package dir, parsed json).
    pub fn find_pkg_scope(&self, vfs: &Vfs, dir: &str) -> Option<(String, Rc<Value>)> {
        let mut cur = path::normalize(dir);
        loop {
            if !cur.ends_with("/node_modules") {
                let pj = path::join(&cur, "package.json");
                if let Some(v) = self.read_pkg(vfs, &pj) {
                    return Some((cur, v));
                }
            }
            if cur == "/" {
                return None;
            }
            cur = path::dirname(&cur);
        }
    }

    pub fn format_of(&self, vfs: &Vfs, file: &str) -> Format {
        let ext = path::extname(file);
        match ext.as_str() {
            ".mjs" | ".mts" => Format::Module,
            ".cjs" | ".cts" => Format::Commonjs,
            ".json" => Format::Json,
            ".wasm" => Format::Wasm,
            ".node" => Format::Addon,
            _ => {
                let ty = self
                    .find_pkg_scope(vfs, &path::dirname(file))
                    .and_then(|(_, v)| v.get("type").and_then(|t| t.as_str()).map(|s| s.to_string()));
                match ty.as_deref() {
                    Some("module") => Format::Module,
                    Some("commonjs") => Format::Commonjs,
                    // Like Node 22.7+/26, `.js` and (type-stripped) `.ts` without a `type` field
                    // are syntax-detected.
                    _ if ext == ".js" || ext == ".ts" || ext.is_empty() => Format::Ambiguous,
                    _ => Format::Commonjs,
                }
            }
        }
    }

    pub fn resolve(&self, vfs: &Vfs, spec: &str, from_dir: &str, mode: Mode) -> Result<Resolved, ResolveError> {
        if let Some(b) = is_builtin(spec) {
            return Ok(Resolved { path: b, format: Format::Builtin });
        }
        let file = self.resolve_path(vfs, spec, from_dir, mode)?;
        let real = vfs.realpath(&file).unwrap_or(file);
        let format = self.format_of(vfs, &real);
        Ok(Resolved { path: real, format })
    }

    fn conditions(mode: Mode) -> &'static [&'static str] {
        match mode {
            Mode::Require => &["require", "node", "node-addons", "default"],
            Mode::Import => &["import", "node", "node-addons", "default"],
        }
    }

    fn resolve_path(&self, vfs: &Vfs, spec: &str, from_dir: &str, mode: Mode) -> Result<String, ResolveError> {
        if spec.is_empty() {
            return Err(ResolveError {
                code: "ERR_INVALID_ARG_VALUE",
                message: "The argument 'id' must be a non-empty string".into(),
            });
        }
        // file: URLs
        let spec_owned;
        let spec = if let Some(rest) = spec.strip_prefix("file://") {
            spec_owned = percent_decode(rest);
            spec_owned.as_str()
        } else {
            spec
        };
        if spec.starts_with('/') || spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
            let target = path::resolve(from_dir, spec);
            let trailing = spec.ends_with('/');
            if !trailing {
                if let Some(f) = self.load_as_file(vfs, &target) {
                    return Ok(f);
                }
            }
            if let Some(f) = self.load_as_directory(vfs, &target, mode) {
                return Ok(f);
            }
            return Err(not_found(spec, from_dir));
        }
        if spec.starts_with('#') {
            return self.resolve_imports(vfs, spec, from_dir, mode);
        }
        let (name, subpath) = split_package_name(spec).ok_or_else(|| not_found(spec, from_dir))?;
        // Self-reference
        if let Some((dir, pkg)) = self.find_pkg_scope(vfs, from_dir) {
            if pkg.get("name").and_then(|n| n.as_str()) == Some(name) {
                if let Some(exports) = pkg.get("exports") {
                    if let Some(r) = self.resolve_exports(vfs, &dir, exports, &subpath, mode, spec)? {
                        return Ok(r);
                    }
                }
            }
        }
        // node_modules lookup
        let mut cur = path::normalize(from_dir);
        loop {
            if path::basename(&cur) != "node_modules" {
                let pkg_dir = path::join(&path::join(&cur, "node_modules"), name);
                if vfs.is_dir(&pkg_dir) {
                    let pkg = self.read_pkg(vfs, &path::join(&pkg_dir, "package.json"));
                    if let Some(exports) = pkg.as_ref().and_then(|p| p.get("exports")) {
                        if !exports.is_null() {
                            return match self.resolve_exports(vfs, &pkg_dir, exports, &subpath, mode, spec)? {
                                Some(r) => Ok(r),
                                None => Err(ResolveError {
                                    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
                                    message: format!(
                                        "Package subpath '{}' is not defined by \"exports\" in {}/package.json",
                                        subpath, pkg_dir
                                    ),
                                }),
                            };
                        }
                    }
                    let target = if subpath == "." { pkg_dir.clone() } else { path::join(&pkg_dir, &subpath) };
                    if subpath != "." {
                        if let Some(f) = self.load_as_file(vfs, &target) {
                            return Ok(f);
                        }
                    }
                    if let Some(f) = self.load_as_directory(vfs, &target, mode) {
                        return Ok(f);
                    }
                } else if subpath == "." {
                    // e.g. node_modules/foo.js
                    if let Some(f) = self.load_as_file(vfs, &pkg_dir) {
                        return Ok(f);
                    }
                }
            }
            if cur == "/" {
                break;
            }
            cur = path::dirname(&cur);
        }
        // Global folders (NODE_PATH-like)
        for global in ["/usr/local/lib/node_modules", "/home/.node_modules"] {
            let target = path::join(global, spec);
            if let Some(f) = self.load_as_file(vfs, &target).or_else(|| self.load_as_directory(vfs, &target, mode)) {
                return Ok(f);
            }
        }
        Err(not_found(spec, from_dir))
    }

    fn load_as_file(&self, vfs: &Vfs, target: &str) -> Option<String> {
        if vfs.is_file(target) {
            return Some(target.to_string());
        }
        for ext in CJS_EXTS {
            let p = format!("{}{}", target, ext);
            if vfs.is_file(&p) {
                return Some(p);
            }
        }
        None
    }

    fn load_index(&self, vfs: &Vfs, dir: &str) -> Option<String> {
        for ext in CJS_EXTS {
            let p = format!("{}/index{}", dir, ext);
            if vfs.is_file(&p) {
                return Some(p);
            }
        }
        None
    }

    fn load_as_directory(&self, vfs: &Vfs, dir: &str, _mode: Mode) -> Option<String> {
        if !vfs.is_dir(dir) {
            return None;
        }
        if let Some(pkg) = self.read_pkg(vfs, &path::join(dir, "package.json")) {
            if let Some(main) = pkg.get("main").and_then(|m| m.as_str()) {
                if !main.is_empty() {
                    let m = path::join(dir, main);
                    if let Some(f) = self.load_as_file(vfs, &m).or_else(|| self.load_index(vfs, &m)) {
                        return Some(f);
                    }
                }
            }
        }
        self.load_index(vfs, dir)
    }

    fn resolve_exports(
        &self,
        vfs: &Vfs,
        pkg_dir: &str,
        exports: &Value,
        subpath: &str,
        mode: Mode,
        spec: &str,
    ) -> Result<Option<String>, ResolveError> {
        // Normalize: string/array/conditions object => { ".": exports }
        let is_subpath_map =
            exports.as_object().map(|o| o.keys().next().map(|k| k.starts_with('.')).unwrap_or(false)).unwrap_or(false);
        if !is_subpath_map {
            if subpath != "." {
                return Ok(None);
            }
            return self.resolve_target(vfs, pkg_dir, exports, None, mode, spec, false);
        }
        let map = exports.as_object().unwrap();
        if let Some(t) = map.get(subpath) {
            if !subpath.contains('*') {
                return self.resolve_target(vfs, pkg_dir, t, None, mode, spec, false);
            }
        }
        // Pattern match: longest prefix wins (Node's PATTERN_KEY_COMPARE)
        let mut best: Option<(&String, String)> = None;
        for key in map.keys() {
            if let Some(star) = key.find('*') {
                let (prefix, suffix) = (&key[..star], &key[star + 1..]);
                if subpath.starts_with(prefix)
                    && subpath.len() >= key.len() - 1
                    && subpath.ends_with(suffix)
                    && subpath != prefix
                {
                    let matched = subpath[prefix.len()..subpath.len() - suffix.len()].to_string();
                    let better = match &best {
                        None => true,
                        Some((bk, _)) => pattern_key_compare(key, bk),
                    };
                    if better {
                        best = Some((key, matched));
                    }
                }
            } else if key.ends_with('/') && subpath.starts_with(key.as_str()) {
                // Deprecated folder mappings
                let matched = subpath[key.len()..].to_string();
                if best.is_none() {
                    let target = map.get(key).unwrap();
                    if let Some(t) = target.as_str() {
                        let p = path::join(pkg_dir, &format!("{}{}", t, matched));
                        if vfs.is_file(&p) {
                            return Ok(Some(p));
                        }
                    }
                }
            }
        }
        if let Some((key, matched)) = best {
            return self.resolve_target(vfs, pkg_dir, &map[key], Some(&matched), mode, spec, false);
        }
        Ok(None)
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_target(
        &self,
        vfs: &Vfs,
        pkg_dir: &str,
        target: &Value,
        pattern: Option<&str>,
        mode: Mode,
        spec: &str,
        is_imports: bool,
    ) -> Result<Option<String>, ResolveError> {
        match target {
            Value::String(t) => {
                let t = match pattern {
                    Some(m) => t.replace('*', m),
                    None => t.clone(),
                };
                if !t.starts_with("./") {
                    if is_imports && !t.starts_with("../") && !t.starts_with('/') {
                        // bare specifier mapping from "imports"
                        return self.resolve_path(vfs, &t, &format!("{}/", pkg_dir), mode).map(Some);
                    }
                    return Err(ResolveError {
                        code: "ERR_INVALID_PACKAGE_TARGET",
                        message: format!("Invalid \"exports\" target \"{}\" for {} in {}", t, spec, pkg_dir),
                    });
                }
                let p = path::join(pkg_dir, &t);
                if vfs.is_file(&p) {
                    Ok(Some(p))
                } else if let Some(f) = self.load_as_file(vfs, &p) {
                    // leniency: missing extension
                    Ok(Some(f))
                } else {
                    Ok(None)
                }
            }
            Value::Array(items) => {
                for item in items {
                    if let Ok(Some(r)) = self.resolve_target(vfs, pkg_dir, item, pattern, mode, spec, is_imports) {
                        return Ok(Some(r));
                    }
                }
                Ok(None)
            }
            Value::Object(conds) => {
                let wanted = Self::conditions(mode);
                for (k, v) in conds {
                    if wanted.contains(&k.as_str()) {
                        if let Some(r) = self.resolve_target(vfs, pkg_dir, v, pattern, mode, spec, is_imports)? {
                            return Ok(Some(r));
                        }
                    }
                }
                Ok(None)
            }
            Value::Null => Ok(None),
            _ => Ok(None),
        }
    }

    fn resolve_imports(&self, vfs: &Vfs, spec: &str, from_dir: &str, mode: Mode) -> Result<String, ResolveError> {
        let (pkg_dir, pkg) = self.find_pkg_scope(vfs, from_dir).ok_or_else(|| not_found(spec, from_dir))?;
        let imports = pkg.get("imports").and_then(|i| i.as_object()).ok_or_else(|| not_found(spec, from_dir))?;
        if let Some(t) = imports.get(spec) {
            if let Some(r) = self.resolve_target(vfs, &pkg_dir, t, None, mode, spec, true)? {
                return Ok(r);
            }
        }
        for (key, t) in imports {
            if let Some(star) = key.find('*') {
                let (prefix, suffix) = (&key[..star], &key[star + 1..]);
                if spec.starts_with(prefix) && spec.ends_with(suffix) && spec.len() >= key.len() - 1 {
                    let m = &spec[prefix.len()..spec.len() - suffix.len()];
                    if let Some(r) = self.resolve_target(vfs, &pkg_dir, t, Some(m), mode, spec, true)? {
                        return Ok(r);
                    }
                }
            }
        }
        Err(ResolveError {
            code: "ERR_PACKAGE_IMPORT_NOT_DEFINED",
            message: format!("Package import specifier \"{}\" is not defined in {}/package.json", spec, pkg_dir),
        })
    }
}

fn pattern_key_compare(a: &str, b: &str) -> bool {
    // true if a is more specific than b
    let ai = a.find('*').map(|i| i + 1).unwrap_or(a.len());
    let bi = b.find('*').map(|i| i + 1).unwrap_or(b.len());
    if ai != bi {
        return ai > bi;
    }
    a.len() > b.len()
}

/// Split `@scope/name/sub/path` into (`@scope/name`, `./sub/path`).
pub fn split_package_name(spec: &str) -> Option<(&str, String)> {
    let mut idx = spec.find('/');
    if spec.starts_with('@') {
        let first = idx?;
        idx = spec[first + 1..].find('/').map(|i| i + first + 1);
    }
    let (name, rest) = match idx {
        Some(i) => (&spec[..i], &spec[i..]),
        None => (spec, ""),
    };
    if name.is_empty() || name.starts_with('.') || name.contains('\\') || name.contains('%') {
        return None;
    }
    Some((name, if rest.is_empty() { ".".to_string() } else { format!(".{}", rest) }))
}

pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vfs::WriteOpts;

    fn setup() -> Vfs {
        let mut v = Vfs::new(Box::new(|| 0.0));
        let files: &[(&str, &str)] = &[
            ("/p/package.json", r##"{"name":"app","type":"module","imports":{"#util":"./src/util.js","#dep":"dep"}}"##),
            ("/p/src/util.js", ""),
            // Condition order matters (Node walks keys in order): koa 3 and @jridgewell/sourcemap-codec.
            (
                "/p/node_modules/ordered/package.json",
                r#"{"name":"ordered","exports":{".":{"require":"./lib/app.js","import":"./dist/app.mjs","default":"./dist/app.mjs"}}}"#,
            ),
            ("/p/node_modules/ordered/lib/app.js", ""),
            ("/p/node_modules/ordered/dist/app.mjs", ""),
            (
                "/p/node_modules/fallback/package.json",
                r#"{"name":"fallback","exports":{".":[{"import":{"types":"./t.d.mts","default":"./dist/x.mjs"},"default":{"default":"./dist/x.umd.js"}},"./dist/x.umd.js"]}}"#,
            ),
            ("/p/node_modules/fallback/dist/x.mjs", ""),
            ("/p/node_modules/fallback/dist/x.umd.js", ""),
            ("/p/src/index.js", ""),
            ("/p/node_modules/dep/package.json", r#"{"name":"dep","main":"lib/main"}"#),
            ("/p/node_modules/dep/lib/main.js", ""),
            ("/p/node_modules/dep/other.js", ""),
            (
                "/p/node_modules/ex/package.json",
                r#"{"name":"ex","exports":{".":{"import":"./esm/index.mjs","require":"./cjs/index.cjs"},"./feature":"./feat.js","./sub/*":"./dist/sub/*.js","./package.json":"./package.json"}}"#,
            ),
            ("/p/node_modules/ex/esm/index.mjs", ""),
            ("/p/node_modules/ex/cjs/index.cjs", ""),
            ("/p/node_modules/ex/feat.js", ""),
            ("/p/node_modules/ex/dist/sub/a.js", ""),
            ("/p/node_modules/@scope/pkg/package.json", r#"{"exports":"./i.js"}"#),
            ("/p/node_modules/@scope/pkg/i.js", ""),
            ("/p/node_modules/dir/index.js", ""),
        ];
        for (p, c) in files {
            v.write_file_p(p, c.as_bytes()).unwrap();
        }
        v.write_file("/p/x.cjs", b"", WriteOpts::overwrite()).unwrap();
        v.mkdir("/p/node_modules/.bin", true).unwrap();
        v.symlink("../dep/other.js", "/p/node_modules/.bin/other").unwrap();
        v
    }

    #[test]
    fn resolution() {
        let v = setup();
        let r = Resolver::new();
        let res = |s: &str, m: Mode| r.resolve(&v, s, "/p/src", m).map(|x| (x.path, x.format));
        assert_eq!(res("fs", Mode::Require).unwrap().1, Format::Builtin);
        assert_eq!(res("node:fs/promises", Mode::Require).unwrap().0, "fs/promises");
        assert_eq!(res("./util", Mode::Require).unwrap(), ("/p/src/util.js".into(), Format::Module));
        assert_eq!(res("../x.cjs", Mode::Require).unwrap().1, Format::Commonjs);
        assert_eq!(res("dep", Mode::Require).unwrap(), ("/p/node_modules/dep/lib/main.js".into(), Format::Ambiguous));
        assert_eq!(res("dep/other", Mode::Require).unwrap().0, "/p/node_modules/dep/other.js");
        assert_eq!(res("ex", Mode::Import).unwrap(), ("/p/node_modules/ex/esm/index.mjs".into(), Format::Module));
        assert_eq!(res("ex", Mode::Require).unwrap().0, "/p/node_modules/ex/cjs/index.cjs");
        assert_eq!(res("ex/feature", Mode::Require).unwrap().0, "/p/node_modules/ex/feat.js");
        assert_eq!(res("ex/sub/a", Mode::Require).unwrap().0, "/p/node_modules/ex/dist/sub/a.js");
        assert_eq!(res("ex/nope", Mode::Require).unwrap_err().code, "ERR_PACKAGE_PATH_NOT_EXPORTED");
        assert_eq!(res("@scope/pkg", Mode::Import).unwrap().0, "/p/node_modules/@scope/pkg/i.js");
        assert_eq!(res("dir", Mode::Require).unwrap().0, "/p/node_modules/dir/index.js");
        assert_eq!(res("#util", Mode::Import).unwrap().0, "/p/src/util.js");
        assert_eq!(res("#dep", Mode::Import).unwrap().0, "/p/node_modules/dep/lib/main.js");
        assert_eq!(res("nope", Mode::Require).unwrap_err().code, "MODULE_NOT_FOUND");
        assert_eq!(
            r.resolve(&v, "./node_modules/.bin/other", "/p", Mode::Require).unwrap().path,
            "/p/node_modules/dep/other.js"
        );
        assert_eq!(res("ordered", Mode::Require).unwrap().0, "/p/node_modules/ordered/lib/app.js");
        assert_eq!(res("ordered", Mode::Import).unwrap().0, "/p/node_modules/ordered/dist/app.mjs");
        assert_eq!(res("fallback", Mode::Import).unwrap().0, "/p/node_modules/fallback/dist/x.mjs");
        assert_eq!(res("fallback", Mode::Require).unwrap().0, "/p/node_modules/fallback/dist/x.umd.js");
        assert_eq!(split_package_name("@a/b/c/d").unwrap(), ("@a/b", "./c/d".to_string()));
    }
}
