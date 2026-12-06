//! Module serving for native ES module loading.
//!
//! Node programs run in a module Worker. ES modules are loaded with the browser's own
//! `import()`, so they keep real ESM semantics (live bindings, cycles, top-level await).
//! The Service Worker intercepts those module fetches and asks the kernel for the source:
//!
//! * ES modules are served with every import specifier rewritten to an absolute URL
//!   (`react` → `/__owc/<id>/fs/home/project/node_modules/react/index.js`).
//! * CommonJS modules imported from ESM are served as a generated facade that calls the
//!   worker's `require()` and re-exports the statically detected named exports (the same
//!   strategy Node uses with `cjs-module-lexer`).
//! * Builtins (`node:fs`) are served as facades over the worker's builtin registry.
//! * JSON is served as `application/json` (Node requires `with { type: 'json' }`).

use crate::kernel::Kernel;
use crate::path;
use crate::resolve::{Format, Mode};
use owc_jsmod as jsmod;
use std::collections::HashSet;

pub struct ModResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

/// Prepare a resolved file for `require()`: returns (format, source).
pub fn prepare_for_require(path: &str, format: Format, src: &[u8]) -> (&'static str, String) {
    let text = String::from_utf8_lossy(src);
    match format {
        Format::Json => ("json", text.into_owned()),
        // ES modules: the runtime transforms them for require(esm) (Node 22.12+ semantics).
        Format::Module => ("module", text.into_owned()),
        Format::Wasm => ("wasm", String::new()),
        Format::Ambiguous if is_esm_source(&text) => ("module", text.into_owned()),
        // TypeScript is returned untouched: the runtime strips the types first and then applies
        // the CommonJS rewrite itself (the JS lexer must not see type syntax).
        _ if crate::resolve::is_typescript(path) => ("commonjs", text.into_owned()),
        _ => ("commonjs", jsmod::rewrite_cjs(&text)),
    }
}

/// Node 22-style syntax detection for ambiguous `.js` files.
fn is_esm_source(src: &str) -> bool {
    match jsmod::analyze_esm(src) {
        Ok(a) => (a.has_module_syntax || a.has_top_level_await) && !looks_like_cjs(src),
        Err(_) => false,
    }
}

fn looks_like_cjs(src: &str) -> bool {
    // Files using both are almost always CJS with a stray `import(` / string; trust CJS markers.
    src.contains("module.exports") || src.contains("exports.") && src.contains("require(")
}

pub fn url_encode_path(p: &str) -> String {
    let mut out = String::with_capacity(p.len());
    for b in p.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'/'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b'@'
            | b'+'
            | b'$'
            | b'!'
            | b'='
            | b',' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

fn is_ident(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    if !chars.all(|c| c.is_alphanumeric() || c == '_' || c == '$') {
        return false;
    }
    !matches!(
        s,
        "break"
            | "case"
            | "catch"
            | "class"
            | "const"
            | "continue"
            | "debugger"
            | "default"
            | "delete"
            | "do"
            | "else"
            | "export"
            | "extends"
            | "false"
            | "finally"
            | "for"
            | "function"
            | "if"
            | "import"
            | "in"
            | "instanceof"
            | "new"
            | "null"
            | "return"
            | "super"
            | "switch"
            | "this"
            | "throw"
            | "true"
            | "try"
            | "typeof"
            | "var"
            | "void"
            | "while"
            | "with"
            | "yield"
            | "let"
            | "static"
            | "enum"
            | "await"
            | "implements"
            | "package"
            | "protected"
            | "interface"
            | "private"
            | "public"
            | "arguments"
            | "eval"
    )
}

/// Generate `export` statements re-exporting `names` from the local binding `__m`.
fn named_exports(names: &[String]) -> String {
    let mut out = String::new();
    for (i, name) in names.iter().enumerate() {
        if name == "default" {
            continue;
        }
        if is_ident(name) {
            out.push_str(&format!("export const {} = __m[{}];\n", name, js_string(name)));
        } else {
            out.push_str(&format!(
                "const __e{} = __m[{}];\nexport {{ __e{} as {} }};\n",
                i,
                js_string(name),
                i,
                js_string(name)
            ));
        }
    }
    out
}

impl Kernel {
    /// Collect CJS export names for `file`, following re-exports.
    fn cjs_export_names(&self, file: &str, seen: &mut HashSet<String>, depth: usize) -> Vec<String> {
        self.cjs_export_names_with(file, None, seen, depth)
    }

    /// As [`Self::cjs_export_names`]; `source` replaces the file's contents (type-stripped TS).
    fn cjs_export_names_with(
        &self,
        file: &str,
        source: Option<&str>,
        seen: &mut HashSet<String>,
        depth: usize,
    ) -> Vec<String> {
        if depth > 8 || !seen.insert(file.to_string()) {
            return vec![];
        }
        let src = match source {
            Some(s) => s.to_string(),
            None => match self.vfs().read_file(file) {
                Ok(d) => String::from_utf8_lossy(d).into_owned(),
                Err(_) => return vec![],
            },
        };
        if path::extname(file) == ".json" {
            return serde_json::from_str::<serde_json::Value>(&src)
                .ok()
                .and_then(|v| v.as_object().map(|o| o.keys().cloned().collect()))
                .unwrap_or_default();
        }
        let analysis = jsmod::analyze_cjs(&src);
        let mut names = analysis.exports;
        let dir = path::dirname(file);
        for re in analysis.reexports {
            let resolved = self.0.resolver.resolve(&self.vfs(), &re, &dir, Mode::Require);
            if let Ok(r) = resolved {
                if r.format == Format::Builtin {
                    if let Some(b) = self.0.config.borrow().builtin_exports.get(&r.path) {
                        names.extend(b.iter().cloned());
                    }
                } else {
                    names.extend(self.cjs_export_names(&r.path, seen, depth + 1));
                }
            }
        }
        let mut uniq = HashSet::new();
        names.retain(|n| uniq.insert(n.clone()));
        names
    }

    /// Serve `kind` (`fs`, `builtin`, `missing`) module `rest` for the Service Worker.
    /// `base` is the URL prefix for this container, e.g. `/__owc/ab12cd`.
    pub fn serve_module(&self, base: &str, kind: &str, rest: &str, query: &str) -> ModResponse {
        self.serve_module_with(base, kind, rest, query, None)
    }

    /// Serve the `fs` module `rest` with embedder-supplied source in place of the file's
    /// contents. Used for TypeScript: the host strips the types (amaro, like Node) and the
    /// kernel then applies the usual ESM rewrite / CJS facade to the result.
    pub fn serve_module_source(&self, base: &str, rest: &str, query: &str, source: &str) -> ModResponse {
        self.serve_module_with(base, "fs", rest, query, Some(source))
    }

    fn serve_module_with(&self, base: &str, kind: &str, rest: &str, query: &str, source: Option<&str>) -> ModResponse {
        let js = |status: u16, body: String| ModResponse {
            status,
            content_type: "text/javascript; charset=utf-8",
            body: body.into_bytes(),
        };
        match kind {
            "builtin" => {
                let name = crate::resolve::percent_decode(rest.trim_start_matches('/'));
                let names = self.0.config.borrow().builtin_exports.get(&name).cloned().unwrap_or_default();
                js(
                    200,
                    format!(
                        "const __m = globalThis.__owc_builtin({});\nexport default __m;\n{}",
                        js_string(&name),
                        named_exports(&names)
                    ),
                )
            }
            "missing" => {
                let mut spec = String::new();
                let mut from = String::new();
                for kv in query.split('&') {
                    if let Some(v) = kv.strip_prefix("spec=") {
                        spec = crate::resolve::percent_decode(v);
                    } else if let Some(v) = kv.strip_prefix("from=") {
                        from = crate::resolve::percent_decode(v);
                    }
                }
                let msg = format!("Cannot find package '{}' imported from {}", spec, from);
                js(
                    200,
                    format!("const e = new Error({}); e.code = 'ERR_MODULE_NOT_FOUND'; throw e;\n", js_string(&msg)),
                )
            }
            "fs" => {
                let file = crate::resolve::percent_decode(rest);
                let file = path::normalize(&file);
                let src = match self.vfs().read_file(&file) {
                    Ok(d) => source.map_or_else(|| d.to_vec(), |s| s.as_bytes().to_vec()),
                    Err(e) => {
                        return js(
                            404,
                            format!(
                                "const e = new Error({}); e.code = 'ERR_MODULE_NOT_FOUND'; throw e;\n",
                                js_string(&format!("Cannot find module '{}' ({})", file, e.code()))
                            ),
                        )
                    }
                };
                let format = self.0.resolver.format_of(&self.vfs(), &file);
                let text = String::from_utf8_lossy(&src).into_owned();
                let as_esm = match format {
                    Format::Module => true,
                    Format::Ambiguous => is_esm_source(&text),
                    Format::Json => {
                        return ModResponse { status: 200, content_type: "application/json; charset=utf-8", body: src };
                    }
                    Format::Wasm => {
                        return ModResponse { status: 200, content_type: "application/wasm", body: src };
                    }
                    _ => false,
                };
                if !as_esm {
                    let names = self.cjs_export_names_with(&file, source, &mut HashSet::new(), 0);
                    return js(
                        200,
                        format!(
                            "const __m = globalThis.__owc_require({});\nexport default __m;\n{}",
                            js_string(&file),
                            named_exports(&names)
                        ),
                    );
                }
                let dir = path::dirname(&file);
                let vfs = self.vfs();
                let resolver = &self.0.resolver;
                let builtin_base = format!("{}/builtin/", base);
                let fs_base = format!("{}/fs", base);
                let rewritten = jsmod::rewrite_esm(&text, &mut |spec, _kind| {
                    Some(match resolver.resolve(&vfs, spec, &dir, Mode::Import) {
                        Ok(r) if r.format == Format::Builtin => format!("{}{}", builtin_base, r.path),
                        Ok(r) => format!("{}{}", fs_base, url_encode_path(&r.path)),
                        Err(_) => format!(
                            "{}/missing?spec={}&from={}",
                            base,
                            url_encode_path(spec).replace('&', "%26"),
                            url_encode_path(&file)
                        ),
                    })
                });
                match rewritten {
                    Ok(code) => js(200, format!("{}\n//# sourceURL=file://{}", code, file)),
                    Err(e) => js(
                        200,
                        format!(
                            "throw new SyntaxError({});\n",
                            js_string(&format!("{} ({}:{})", e.message, file, e.offset))
                        ),
                    ),
                }
            }
            _ => js(404, "throw new Error('unknown module kind')".into()),
        }
    }
}
