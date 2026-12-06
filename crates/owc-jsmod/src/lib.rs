//! owc-jsmod: lexer-level JavaScript module analysis and rewriting for
//! OpenWebContainer.
//!
//! * [`analyze_esm`] / [`rewrite_esm`]: find and rewrite ES module import
//!   specifiers, dynamic `import()` and `import.meta` so modules can be loaded
//!   natively by the browser from a virtual filesystem.
//! * [`rewrite_cjs`]: prepare CommonJS source for function wrapping.
//! * [`analyze_cjs`]: static detection of CommonJS named exports with the
//!   semantics of Node's `cjs-module-lexer`.
//! * [`detect_module_syntax`]: Node 22 style ESM syntax detection.
//!
//! No dependencies; compiles for `wasm32-unknown-unknown`. All offsets are
//! UTF-8 byte offsets into the input `&str`.

mod cjs;
mod esm;
mod scan;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportKind {
    /// `import x from 's'`, `import 's'`
    Static,
    /// `export ... from 's'`
    ExportFrom,
    /// `import('s')` whose argument is a plain string literal (or a template
    /// literal without substitutions). Also used for `import.defer(...)` /
    /// `import.source(...)` phase imports with literal arguments.
    DynamicLiteral,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportRef {
    /// Decoded string value of the specifier.
    pub specifier: String,
    /// Byte offset of the opening quote.
    pub start: usize,
    /// Byte offset just past the closing quote.
    pub end: usize,
    pub kind: ImportKind,
}

#[derive(Debug, Clone, Default)]
pub struct EsmAnalysis {
    /// In source order.
    pub imports: Vec<ImportRef>,
    /// Any static import/export declaration or `import.meta`.
    pub has_module_syntax: bool,
    pub has_dynamic_import: bool,
    pub has_import_meta: bool,
    /// Best effort: `await` at function depth 0.
    pub has_top_level_await: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LexError {
    pub message: String,
    /// Byte offset where the error was detected.
    pub offset: usize,
}

impl std::fmt::Display for LexError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (at byte offset {})", self.message, self.offset)
    }
}

impl std::error::Error for LexError {}

pub fn analyze_esm(src: &str) -> Result<EsmAnalysis, LexError> {
    let sc = esm::scan(src)?;
    let mut imports: Vec<ImportRef> = sc.live_imports().cloned().collect();
    imports.sort_by_key(|r| r.start);
    Ok(EsmAnalysis {
        imports,
        has_module_syntax: sc.has_module_syntax,
        has_dynamic_import: sc.dyns.iter().any(|d| !d.cancelled),
        has_import_meta: sc.has_import_meta,
        has_top_level_await: sc.has_tla,
    })
}

struct Edit {
    at: usize,
    del: usize,
    order: u8,
    text: String,
}

fn apply_edits(src: &str, mut edits: Vec<Edit>) -> String {
    edits.sort_by_key(|e| (e.at, e.order));
    let extra: usize = edits.iter().map(|e| e.text.len()).sum();
    let mut out = String::with_capacity(src.len() + extra);
    let mut cur = 0;
    for e in edits {
        if e.at < cur {
            // Overlapping edit (should not happen); skip defensively.
            continue;
        }
        out.push_str(&src[cur..e.at]);
        out.push_str(&e.text);
        cur = e.at + e.del;
    }
    out.push_str(&src[cur..]);
    out
}

/// Replacement text for a string literal span that keeps line count stable:
/// if the original literal contained line continuations, re-emit those line
/// terminators inside a trailing block comment.
fn literal_replacement(original: &str, new_value: &str) -> String {
    let mut t = scan::json_quote(new_value);
    if original.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        t.push_str("/*");
        let b = original.as_bytes();
        let mut i = 0;
        while i < b.len() {
            match b[i] {
                b'\r' if b.get(i + 1) == Some(&b'\n') => {
                    t.push_str("\r\n");
                    i += 2;
                    continue;
                }
                b'\r' => t.push('\r'),
                b'\n' => t.push('\n'),
                _ => {}
            }
            i += 1;
        }
        for c in original.chars() {
            if c == '\u{2028}' || c == '\u{2029}' {
                t.push(c);
            }
        }
        t.push_str("*/");
    }
    t
}

/// Edits turning a dynamic import into `__owc_import(<first_arg>, ...)`.
/// `import.defer(` is rewritten too (evaluated eagerly); `import.source(`
/// cannot be emulated and is left untouched.
fn dyn_edits(src: &str, d: &esm::DynImport, first_arg: &str, edits: &mut Vec<Edit>) {
    match d.phase {
        esm::Phase::None => {
            edits.push(Edit { at: d.kw_start, del: 6, order: 0, text: "__owc_import".into() });
        }
        esm::Phase::Defer => {
            let mut text = String::from("__owc_import");
            let span = &src[d.kw_start..d.paren];
            let b = span.as_bytes();
            for (i, &c) in b.iter().enumerate() {
                if c == b'\n' || (c == b'\r' && b.get(i + 1) != Some(&b'\n')) {
                    text.push('\n');
                } else if c == b'\r' {
                    text.push('\r');
                }
            }
            for c in span.chars() {
                if c == '\u{2028}' || c == '\u{2029}' {
                    text.push(c);
                }
            }
            edits.push(Edit { at: d.kw_start, del: d.paren - d.kw_start, order: 0, text });
        }
        esm::Phase::Source => return,
    }
    edits.push(Edit { at: d.paren + 1, del: 0, order: 1, text: format!("{first_arg}, ") });
}

/// Rewrite an ES module for native browser loading.
///
/// * Static `import ... from '<s>'`, `import '<s>'`, `export ... from '<s>'`:
///   `resolve(spec, kind)`; `Some(new)` replaces the literal (incl. quotes)
///   with a JSON-style double-quoted string.
/// * Dynamic `import(` → `__owc_import(import.meta.url, ` (the `import`
///   keyword is replaced and the extra argument inserted after `(`, so
///   comments/newlines between them are preserved).
/// * `import.meta` → `__owc_meta(import.meta)` (wrapped in place).
/// * `import.defer(` is rewritten like `import(` (evaluated eagerly);
///   `import.source(` is left untouched (cannot be emulated).
/// * Import attributes are left untouched. Newlines are never added/removed;
///   if a replaced specifier contained line continuations, the line breaks
///   are re-emitted in a trailing `/* */` comment.
pub fn rewrite_esm(src: &str, resolve: &mut dyn FnMut(&str, ImportKind) -> Option<String>) -> Result<String, LexError> {
    let sc = esm::scan(src)?;
    let mut edits = Vec::new();
    for r in sc.live_imports() {
        if r.kind == ImportKind::DynamicLiteral {
            continue;
        }
        if let Some(new) = resolve(&r.specifier, r.kind) {
            edits.push(Edit {
                at: r.start,
                del: r.end - r.start,
                order: 0,
                text: literal_replacement(&src[r.start..r.end], &new),
            });
        }
    }
    for d in sc.live_dyns() {
        dyn_edits(src, d, "import.meta.url", &mut edits);
    }
    for &(s, e) in &sc.metas {
        edits.push(Edit { at: s, del: 0, order: 2, text: "__owc_meta(".into() });
        edits.push(Edit { at: e, del: 0, order: 3, text: ")".into() });
    }
    Ok(apply_edits(src, edits))
}

/// Prepare CommonJS source for wrapping in a function:
/// * leading `#!...` hashbang → `//...` (same length, newline kept);
/// * every dynamic `import(` → `__owc_import(__filename, `;
/// * `import.meta` is left alone (it is a syntax error in CJS).
///
/// If the source cannot be lexed, only the hashbang replacement is applied.
pub fn rewrite_cjs(src: &str) -> String {
    let base: std::borrow::Cow<str> = if let Some(rest) = src.strip_prefix("#!") {
        std::borrow::Cow::Owned(format!("//{}", rest))
    } else {
        std::borrow::Cow::Borrowed(src)
    };
    let sc = match esm::scan(&base) {
        Ok(sc) => sc,
        Err(_) => return base.into_owned(),
    };
    let mut edits = Vec::new();
    for d in sc.live_dyns() {
        dyn_edits(&base, d, "__filename", &mut edits);
    }
    if edits.is_empty() {
        return base.into_owned();
    }
    apply_edits(&base, edits)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CjsExports {
    /// Detected export names, deduped, first-seen order.
    pub exports: Vec<String>,
    /// Specifiers of modules whose exports are re-exported.
    pub reexports: Vec<String>,
}

/// Static detection of CommonJS named exports (port of Node's
/// cjs-module-lexer). Like Node, any lex error (or ESM syntax) yields an
/// empty result.
pub fn analyze_cjs(src: &str) -> CjsExports {
    match cjs::parse(src) {
        Ok((exports, reexports)) => CjsExports { exports, reexports },
        Err(_) => CjsExports::default(),
    }
}

/// True if `src` contains ESM syntax (static import/export or
/// `import.meta`). Returns false on lex errors.
pub fn detect_module_syntax(src: &str) -> bool {
    esm::scan(src).map(|s| s.has_module_syntax).unwrap_or(false)
}

#[cfg(test)]
mod tests;
