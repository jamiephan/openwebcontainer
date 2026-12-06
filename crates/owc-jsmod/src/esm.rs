//! ES module lexer: finds static import/export specifiers, dynamic `import(`,
//! `import.meta`, and (best effort) top-level await.
//!
//! The tokenizer follows the design of es-module-lexer / cjs-module-lexer
//! (Guy Bedford): a single linear pass that skips strings, comments, template
//! literals and regular expressions, using the previous significant token
//! (plus a stack of open brackets remembering the token before each opener)
//! to disambiguate regex vs. division.

use crate::scan::*;
use crate::{ImportKind, ImportRef, LexError};

#[derive(Debug, Clone, Copy)]
pub(crate) struct DynImport {
    /// Byte offset of the `import` keyword.
    pub kw_start: usize,
    /// Byte offset of the `(`.
    pub paren: usize,
    /// Set when it turned out to be a method named `import` (`import() {}`).
    pub cancelled: bool,
    pub phase: Phase,
}

/// Import phase of a dynamic import (`import.defer(...)`, `import.source(...)`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Phase {
    None,
    Defer,
    Source,
}

#[derive(Debug, Default)]
pub(crate) struct EsmScan {
    /// Import refs plus, for dynamic literals, the index of their DynImport.
    pub imports: Vec<(ImportRef, Option<usize>)>,
    pub dyns: Vec<DynImport>,
    /// (start of `import`, end just past `meta`)
    pub metas: Vec<(usize, usize)>,
    pub has_module_syntax: bool,
    pub has_import_meta: bool,
    pub has_tla: bool,
}

impl EsmScan {
    pub fn live_imports(&self) -> impl Iterator<Item = &ImportRef> {
        self.imports.iter().filter(move |(_, d)| d.is_none_or(|i| !self.dyns[i].cancelled)).map(|(r, _)| r)
    }
    pub fn live_dyns(&self) -> impl Iterator<Item = &DynImport> {
        self.dyns.iter().filter(|d| !d.cancelled)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Paren,
    DynParen(usize),
    Bracket,
    Brace,
    Template,
}

#[derive(Clone, Copy, Debug)]
struct Open {
    kind: Kind,
    /// Position of the last significant token before the opener (None = start of input).
    prev: Option<usize>,
    /// Brace is a function / arrow / method / class body (for TLA tracking).
    func: bool,
    /// Brace is a class body.
    class: bool,
}

struct Lexer<'a> {
    s: &'a [u8],
    pos: usize,
    last: Option<usize>,
    last_slash_div: bool,
    stack: Vec<Open>,
    last_popped: Option<Open>,
    class_pending: Option<usize>,
    fn_depth: usize,
    arrows: Vec<usize>,
    out: EsmScan,
}

#[inline]
fn is_expr_punct(c: u8) -> bool {
    // ! % & ( * + , - . : ; < = > ? [ ^ { | ~
    matches!(
        c,
        b'!' | b'%'
            | b'&'
            | b'('
            | b'*'
            | b'+'
            | b','
            | b'-'
            | b'.'
            | b':'
            | b';'
            | b'<'
            | b'='
            | b'>'
            | b'?'
            | b'['
            | b'^'
            | b'{'
            | b'|'
            | b'~'
    )
}

#[inline]
fn is_run_byte(b: u8) -> bool {
    is_ascii_ident_part(b) || b == b'\\' || b == b'#' || b >= 0x80
}

pub(crate) fn scan(src: &str) -> Result<EsmScan, LexError> {
    let mut lx = Lexer {
        s: src.as_bytes(),
        pos: 0,
        last: None,
        last_slash_div: false,
        stack: Vec::with_capacity(64),
        last_popped: None,
        class_pending: None,
        fn_depth: 0,
        arrows: Vec::new(),
        out: EsmScan::default(),
    };
    lx.run()?;
    Ok(lx.out)
}

impl<'a> Lexer<'a> {
    fn err(&self, msg: &str) -> LexError {
        LexError { message: msg.to_string(), offset: self.pos.min(self.s.len()) }
    }

    fn err_at(&self, msg: &str, at: usize) -> LexError {
        LexError { message: msg.to_string(), offset: at.min(self.s.len()) }
    }

    fn run(&mut self) -> Result<(), LexError> {
        let s = self.s;
        let n = s.len();
        if s.starts_with(b"#!") {
            self.pos = 2;
            while self.pos < n && s[self.pos] != b'\n' && s[self.pos] != b'\r' && !is_unicode_line_sep(s, self.pos) {
                self.pos += 1;
            }
        }
        while self.pos < n {
            let b = s[self.pos];
            match b {
                b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C => {
                    self.pos += 1;
                    continue;
                }
                b'/' => match s.get(self.pos + 1) {
                    Some(b'/') => {
                        self.line_comment();
                        continue;
                    }
                    Some(b'*') => {
                        self.block_comment()?;
                        continue;
                    }
                    _ => {
                        if self.regex_allowed() {
                            self.regex()?;
                            self.last_slash_div = false;
                        } else {
                            self.last_slash_div = true;
                        }
                    }
                },
                b'\'' | b'"' => self.string(b)?,
                b'`' => self.template()?,
                b'(' => self.push(Kind::Paren, false, false),
                b'[' => self.push(Kind::Bracket, false, false),
                b')' | b']' => self.close_paren()?,
                b'{' => self.open_brace(),
                b'}' => self.close_brace()?,
                b',' | b';' => {
                    let d = self.stack.len();
                    while matches!(self.arrows.last(), Some(&m) if m >= d) {
                        self.arrows.pop();
                    }
                }
                b'>' => {
                    if self.pos > 0 && s[self.pos - 1] == b'=' && self.last == Some(self.pos - 1) {
                        let c = self.peek_sig(self.pos + 1);
                        if c != b'{' {
                            self.arrows.push(self.stack.len());
                        }
                    }
                }
                _ if is_run_byte(b) => {
                    if b >= 0x80 {
                        let l = unicode_ws_len(s, self.pos);
                        if l > 0 {
                            self.pos += l;
                            continue;
                        }
                    }
                    self.word()?;
                }
                _ => {}
            }
            self.last = Some(self.pos);
            self.pos += 1;
        }
        if let Some(top) = self.stack.last() {
            return Err(self.err(match top.kind {
                Kind::Template => "Unterminated template",
                Kind::Brace => "Unterminated braces",
                _ => "Unterminated parens/brackets",
            }));
        }
        Ok(())
    }

    // ---------------------------------------------------------------- tokens

    fn line_comment(&mut self) {
        let s = self.s;
        self.pos += 2;
        while self.pos < s.len() {
            let c = s[self.pos];
            if c == b'\n' || c == b'\r' || (c == 0xE2 && is_unicode_line_sep(s, self.pos)) {
                return;
            }
            self.pos += 1;
        }
    }

    fn block_comment(&mut self) -> Result<(), LexError> {
        let s = self.s;
        let start = self.pos;
        let mut j = self.pos + 2;
        while j + 1 < s.len() {
            if s[j] == b'*' && s[j + 1] == b'/' {
                self.pos = j + 2;
                return Ok(());
            }
            j += 1;
        }
        Err(self.err_at("Unterminated comment", start))
    }

    /// pos at opening quote; leaves pos at closing quote.
    fn string(&mut self, q: u8) -> Result<(), LexError> {
        let s = self.s;
        let start = self.pos;
        let mut j = self.pos + 1;
        while j < s.len() {
            let c = s[j];
            if c == q {
                self.pos = j;
                return Ok(());
            }
            if c == b'\\' {
                if s.get(j + 1) == Some(&b'\r') && s.get(j + 2) == Some(&b'\n') {
                    j += 3;
                } else {
                    j += 2;
                }
                continue;
            }
            if c == b'\n' || c == b'\r' {
                break;
            }
            j += 1;
        }
        Err(self.err_at("Unterminated string", start))
    }

    /// pos at '`' (start) or '}' (continuation after `${ ... }`). Leaves pos at
    /// the closing '`' or at the '{' of a `${` (after pushing a Template entry).
    fn template(&mut self) -> Result<(), LexError> {
        let s = self.s;
        let start = self.pos;
        let mut j = self.pos + 1;
        while j < s.len() {
            match s[j] {
                b'`' => {
                    self.pos = j;
                    return Ok(());
                }
                b'\\' => j += 2,
                b'$' if s.get(j + 1) == Some(&b'{') => {
                    self.pos = j + 1;
                    self.push(Kind::Template, false, false);
                    return Ok(());
                }
                _ => j += 1,
            }
        }
        Err(self.err_at("Unterminated template", start))
    }

    /// pos at opening '/'; leaves pos at closing '/'.
    fn regex(&mut self) -> Result<(), LexError> {
        let s = self.s;
        let start = self.pos;
        let mut j = self.pos + 1;
        let mut in_class = false;
        while j < s.len() {
            match s[j] {
                b'/' if !in_class => {
                    self.pos = j;
                    return Ok(());
                }
                b'[' => in_class = true,
                b']' => in_class = false,
                b'\\' => {
                    j += 2;
                    continue;
                }
                b'\n' | b'\r' => break,
                _ => {}
            }
            j += 1;
        }
        Err(self.err_at("Unterminated regular expression", start))
    }

    /// Skip whitespace and comments; returns the byte at the new pos (0 at EOF).
    fn ws(&mut self) -> Result<u8, LexError> {
        let s = self.s;
        loop {
            if self.pos >= s.len() {
                return Ok(0);
            }
            let b = s[self.pos];
            match b {
                b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C => self.pos += 1,
                b'/' => match s.get(self.pos + 1) {
                    Some(b'/') => self.line_comment(),
                    Some(b'*') => self.block_comment()?,
                    _ => return Ok(b),
                },
                _ if b >= 0x80 => {
                    let l = unicode_ws_len(s, self.pos);
                    if l == 0 {
                        return Ok(b);
                    }
                    self.pos += l;
                }
                _ => return Ok(b),
            }
        }
    }

    /// Peek the next significant byte starting at `from` (0 at EOF / on error).
    fn peek_sig(&mut self, from: usize) -> u8 {
        let save = self.pos;
        self.pos = from;
        let c = self.ws().unwrap_or(0);
        self.pos = save;
        c
    }

    /// End (exclusive) of the identifier-ish token run starting at `i`.
    fn run_end(&self, mut i: usize) -> usize {
        let s = self.s;
        while i < s.len() {
            let c = s[i];
            if is_ascii_ident_part(c) || c == b'\\' || c == b'#' {
                i += 1;
            } else if c >= 0x80 {
                if unicode_ws_len(s, i) > 0 {
                    break;
                }
                i += decode_char_at(s, i).1;
            } else {
                break;
            }
        }
        i
    }

    fn word_at(&self, i: usize, w: &[u8]) -> bool {
        self.s.len() >= i + w.len() && &self.s[i..i + w.len()] == w && self.run_end(i) == i + w.len()
    }

    /// The ASCII word ending at `end` (inclusive), if the token there is a
    /// word not accessed as a member (`.word`).
    fn word_ending_at(&self, end: usize) -> Option<&'a [u8]> {
        let s = self.s;
        if !is_ascii_ident_part(s[end]) {
            return None;
        }
        let mut st = end;
        while st > 0 && is_ascii_ident_part(s[st - 1]) {
            st -= 1;
        }
        if st > 0 && (s[st - 1] == b'.' || s[st - 1] >= 0x80 || s[st - 1] == b'\\' || s[st - 1] == b'#') {
            return None;
        }
        Some(&s[st..=end])
    }

    /// Word preceding the word that ends at `end`.
    fn prev_word(&self, end: usize) -> Option<&'a [u8]> {
        let s = self.s;
        let mut st = end;
        while st > 0 && is_ascii_ident_part(s[st - 1]) {
            st -= 1;
        }
        let mut j = st;
        while j > 0 && matches!(s[j - 1], b' ' | b'\t' | b'\n' | b'\r') {
            j -= 1;
        }
        if j == 0 || j == st {
            return None;
        }
        self.word_ending_at(j - 1)
    }

    /// End position (inclusive) of the significant token before the token
    /// starting at `tok_start` (whitespace skipped; with `same_line`, a line
    /// break stops the search).
    fn prev_token_end(&self, tok_start: usize, same_line: bool) -> Option<usize> {
        let s = self.s;
        let mut j = tok_start;
        while j > 0 {
            match s[j - 1] {
                b' ' | b'\t' => j -= 1,
                b'\n' | b'\r' if !same_line => j -= 1,
                _ => break,
            }
        }
        if j == 0 || matches!(s[j - 1], b'\n' | b'\r') {
            return None;
        }
        Some(j - 1)
    }

    fn word_start(&self, end: usize) -> usize {
        let mut st = end;
        while st > 0 && is_ascii_ident_part(self.s[st - 1]) {
            st -= 1;
        }
        st
    }

    /// Raw ASCII word ending at `end` (inclusive), ignoring member access.
    fn raw_word_ending_at(&self, end: usize) -> Option<&'a [u8]> {
        if !is_ascii_ident_part(self.s[end]) {
            return None;
        }
        Some(&self.s[self.word_start(end)..=end])
    }

    fn is_for_paren(&self, prev: Option<usize>) -> bool {
        match prev.and_then(|p| self.word_ending_at(p).map(|w| (p, w))) {
            Some((_, b"for")) => true,
            Some((p, b"await")) => self.prev_word(p) == Some(b"for"),
            _ => false,
        }
    }

    /// `of` at `lt` (its last byte) is the for-of keyword (rather than an identifier).
    fn of_is_keyword(&self, lt: usize) -> bool {
        let Some(top) = self.stack.last() else { return false };
        if top.kind != Kind::Paren || !self.is_for_paren(top.prev) {
            return false;
        }
        let Some(pe) = self.prev_token_end(lt - 1, false) else { return false };
        let c = self.s[pe];
        if c == b']' || c == b'}' {
            return true;
        }
        let ws = self.word_start(pe);
        if ws > 0 && self.s[ws - 1] == b'.' {
            // member expression target: `for (a.b of ...)`
            return is_ascii_ident_part(c);
        }
        match self.raw_word_ending_at(pe) {
            None => false,
            Some(b"var" | b"let" | b"const") => false,
            // `await using of of x` declares `of`; plain `for (using of x)` is the identifier `using`
            Some(b"using") => self.prev_word(pe) != Some(b"await"),
            Some(b"of") => !self.of_is_keyword(pe),
            Some(w) => !matches!(
                w,
                b"in"
                    | b"typeof"
                    | b"instanceof"
                    | b"new"
                    | b"delete"
                    | b"void"
                    | b"await"
                    | b"yield"
                    | b"return"
                    | b"case"
                    | b"do"
                    | b"else"
                    | b"throw"
            ),
        }
    }

    fn is_expr_keyword(&self, lt: usize) -> bool {
        match self.word_ending_at(lt) {
            Some(b"of") => self.of_is_keyword(lt),
            Some(
                b"return" | b"typeof" | b"instanceof" | b"in" | b"new" | b"delete" | b"void" | b"throw" | b"case"
                | b"do" | b"else" | b"yield" | b"await" | b"default" | b"extends" | b"debugger" | b"break"
                | b"continue",
            ) => true,
            Some(_) => {
                // label after `break` / `continue` (must be on the same line)
                let st = self.word_start(lt);
                matches!(
                    self.prev_token_end(st, true).and_then(|p| self.word_ending_at(p)),
                    Some(b"break") | Some(b"continue")
                )
            }
            None => false,
        }
    }

    /// `)` closing `if (...)`, `while (...)`, `for (...)`, `with (...)` => regex may follow.
    fn is_paren_keyword(&self, prev: Option<usize>) -> bool {
        match prev.and_then(|p| self.word_ending_at(p)) {
            Some(w) => matches!(w, b"if" | b"while" | b"for" | b"with"),
            None => false,
        }
    }

    /// `( ... ) {` where the brace is a statement block, not a function body.
    fn is_control_paren(&self, prev: Option<usize>) -> bool {
        match prev.and_then(|p| self.word_ending_at(p).map(|w| (p, w))) {
            Some((p, w)) => match w {
                b"if" | b"while" | b"for" | b"with" | b"switch" | b"catch" => true,
                b"await" => self.prev_word(p) == Some(b"for"),
                _ => false,
            },
            None => false,
        }
    }

    /// Token before `{` indicates that the brace is a block (so `}` ends a statement).
    fn is_expr_terminator(&self, prev: Option<usize>) -> bool {
        let s = self.s;
        let Some(p) = prev else { return true };
        match s[p] {
            b'>' => p > 0 && s[p - 1] == b'=',
            b';' | b')' | b'{' => true,
            _ => matches!(
                self.word_ending_at(p),
                Some(b"catch") | Some(b"finally") | Some(b"else") | Some(b"try") | Some(b"do")
            ),
        }
    }

    fn regex_allowed(&self) -> bool {
        let s = self.s;
        let Some(lt) = self.last else { return true };
        let c = s[lt];
        let p1 = if lt > 0 { s[lt - 1] } else { 0 };
        if is_expr_punct(c)
            && !(c == b'.' && p1.is_ascii_digit())
            && !(c == b'+' && p1 == b'+')
            && !(c == b'-' && p1 == b'-')
        {
            return true;
        }
        match c {
            b')' => self.last_popped.is_some_and(|p| self.is_paren_keyword(p.prev)),
            b'}' => self.last_popped.is_some_and(|p| p.class || self.is_expr_terminator(p.prev)),
            b'/' => self.last_slash_div,
            _ => self.is_expr_keyword(lt),
        }
    }

    /// Is the keyword starting at `start` used as a member name (`a.import`, `a?.import`)?
    fn after_member(&self) -> bool {
        let s = self.s;
        match self.last {
            Some(lt) if s[lt] == b'.' => !(lt >= 2 && s[lt - 1] == b'.' && s[lt - 2] == b'.'),
            _ => false,
        }
    }

    // ------------------------------------------------------------- brackets

    fn push(&mut self, kind: Kind, func: bool, class: bool) {
        self.stack.push(Open { kind, prev: self.last, func, class });
        if func {
            self.fn_depth += 1;
        }
    }

    fn popped(&mut self, top: Open) {
        if top.func {
            self.fn_depth -= 1;
        }
        self.last_popped = Some(top);
        let d = self.stack.len();
        while matches!(self.arrows.last(), Some(&m) if m > d) {
            self.arrows.pop();
        }
    }

    fn close_paren(&mut self) -> Result<(), LexError> {
        match self.stack.pop() {
            None => Err(self.err("Unexpected closing bracket")),
            Some(top) if top.kind == Kind::Template => Err(self.err("Unexpected closing bracket")),
            Some(top) => {
                self.popped(top);
                Ok(())
            }
        }
    }

    fn open_brace(&mut self) {
        let s = self.s;
        let depth = self.stack.len();
        let is_class = self.class_pending == Some(depth);
        if is_class {
            self.class_pending = None;
        }
        let mut func = is_class;
        if let Some(lt) = self.last {
            match s[lt] {
                b')' => {
                    if let Some(p) = self.last_popped {
                        match p.kind {
                            Kind::DynParen(i) => {
                                // `import(...) {` is a method named import, not a dynamic import.
                                self.out.dyns[i].cancelled = true;
                                func = true;
                            }
                            Kind::Paren if !self.is_control_paren(p.prev) => {
                                func = true;
                            }
                            _ => {}
                        }
                    }
                }
                b'>' if lt > 0 && s[lt - 1] == b'=' => func = true,
                _ => {}
            }
        }
        self.push(Kind::Brace, func, is_class);
    }

    fn close_brace(&mut self) -> Result<(), LexError> {
        match self.stack.pop() {
            None => Err(self.err("Unexpected closing brace")),
            Some(top) => {
                self.popped(top);
                if top.kind == Kind::Template {
                    self.template()?;
                }
                Ok(())
            }
        }
    }

    // ---------------------------------------------------------------- words

    /// pos at the first byte of an identifier-ish run. Leaves pos at the last
    /// byte of whatever was consumed.
    fn word(&mut self) -> Result<(), LexError> {
        let start = self.pos;
        let end = self.run_end(start);
        self.pos = end - 1;
        let w = &self.s[start..end];
        match w {
            b"import" => {
                if !self.after_member() {
                    self.kw_import(start)?;
                }
            }
            b"export" => {
                if self.stack.is_empty() && !self.after_member() {
                    self.kw_export(start)?;
                }
            }
            b"class" => {
                if !self.after_member() {
                    let c = self.s.get(end).copied().unwrap_or(0);
                    if matches!(c, b' ' | b'\t' | b'\n' | b'\r' | b'{' | b'/')
                        || unicode_ws_len(self.s, end.min(self.s.len().saturating_sub(1))) > 0
                    {
                        self.class_pending = Some(self.stack.len());
                    }
                }
            }
            b"await" if self.fn_depth == 0 && self.arrows.is_empty() && !self.after_member() => {
                let c = self.peek_sig(end);
                if is_ascii_ident_part(c)
                    || matches!(c, b'\'' | b'"' | b'`' | b'(' | b'[' | b'!' | b'~' | b'+' | b'-' | b'/' | b'\\' | b'#')
                    || c >= 0x80
                {
                    self.out.has_tla = true;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Read a quoted string at pos (pos at quote). Returns (start, end) where
    /// end is just past the closing quote; leaves pos at the closing quote.
    fn read_specifier(&mut self, q: u8) -> Result<(usize, usize, String), LexError> {
        let start = self.pos;
        self.string(q)?;
        let end = self.pos + 1;
        let v = decode_string_lossy(&self.s[start..end])
            .map_err(|_| self.err_at("Invalid escape sequence in module specifier", start))?;
        Ok((start, end, v))
    }

    fn add_import(&mut self, start: usize, end: usize, specifier: String, kind: ImportKind, dyn_idx: Option<usize>) {
        self.out.imports.push((ImportRef { specifier, start, end, kind }, dyn_idx));
    }

    /// Skip a `{ ... }` import/export clause (pos at '{'); leaves pos just past '}'.
    fn skip_clause_braces(&mut self) -> Result<(), LexError> {
        let open = self.pos;
        self.pos += 1;
        loop {
            let c = self.ws()?;
            if self.pos >= self.s.len() {
                return Err(self.err_at("Unterminated import/export clause", open));
            }
            match c {
                b'}' => {
                    self.pos += 1;
                    return Ok(());
                }
                b'\'' | b'"' => {
                    self.string(c)?;
                    self.pos += 1;
                }
                b'\\' => {
                    // identifier escape; `\u{...}` contains braces
                    if self.s.get(self.pos + 1) == Some(&b'u') && self.s.get(self.pos + 2) == Some(&b'{') {
                        let mut j = self.pos + 3;
                        while j < self.s.len() && self.s[j] != b'}' {
                            j += 1;
                        }
                        self.pos = j + 1;
                    } else {
                        self.pos += 2;
                    }
                }
                _ => self.pos += 1,
            }
        }
    }

    fn kw_import(&mut self, start: usize) -> Result<(), LexError> {
        let kw_last = start + 5;
        self.pos = start + 6;
        let c = self.ws()?;
        match c {
            b'(' => self.dynamic_import(start, kw_last, Phase::None),
            b'.' => {
                self.pos += 1;
                self.ws()?;
                let p = self.pos;
                if self.word_at(p, b"meta") {
                    self.out.metas.push((start, p + 4));
                    self.out.has_import_meta = true;
                    self.out.has_module_syntax = true;
                    self.pos = p + 3;
                    return Ok(());
                }
                for (w, ph) in [(&b"defer"[..], Phase::Defer), (&b"source"[..], Phase::Source)] {
                    if self.word_at(p, w) {
                        self.pos = p + w.len();
                        if self.ws()? == b'(' {
                            return self.dynamic_import(start, p + w.len() - 1, ph);
                        }
                    }
                }
                self.pos = kw_last;
                Ok(())
            }
            _ => {
                let ws_between = self.pos > start + 6;
                let clause = matches!(c, b'\'' | b'"' | b'{' | b'*')
                    || (ws_between && (c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c == b'\\' || c >= 0x80));
                if !clause || !self.stack.is_empty() {
                    self.pos = kw_last;
                    return Ok(());
                }
                self.static_import(start)
            }
        }
    }

    /// pos at the `(` of `import(` / `import.defer(` / `import.source(`.
    /// `prev` is the last byte of the token before the `(`.
    fn dynamic_import(&mut self, start: usize, prev: usize, phase: Phase) -> Result<(), LexError> {
        let s = self.s;
        let paren = self.pos;
        let idx = self.out.dyns.len();
        self.out.dyns.push(DynImport { kw_start: start, paren, cancelled: false, phase });
        self.stack.push(Open { kind: Kind::DynParen(idx), prev: Some(prev), func: false, class: false });
        // Try to read a plain string literal argument.
        self.pos = paren + 1;
        let c2 = self.ws()?;
        if c2 == b'\'' || c2 == b'"' {
            let (ss, se, v) = self.read_specifier(c2)?;
            let c3 = self.peek_sig(se);
            if c3 == b')' || c3 == b',' {
                self.add_import(ss, se, v, ImportKind::DynamicLiteral, Some(idx));
            }
            // pos at closing quote
            return Ok(());
        }
        if c2 == b'`' {
            let ts = self.pos;
            let mut j = ts + 1;
            let mut simple_end = None;
            while j < s.len() {
                match s[j] {
                    b'`' => {
                        simple_end = Some(j + 1);
                        break;
                    }
                    b'\\' => j += 2,
                    b'$' if s.get(j + 1) == Some(&b'{') => break,
                    _ => j += 1,
                }
            }
            if let Some(te) = simple_end {
                if let Some(v) = decode_template(&s[ts..te]) {
                    let c3 = self.peek_sig(te);
                    if c3 == b')' || c3 == b',' {
                        self.add_import(ts, te, v, ImportKind::DynamicLiteral, Some(idx));
                    }
                }
                self.pos = te - 1;
                return Ok(());
            }
        }
        self.pos = paren;
        Ok(())
    }

    fn static_import(&mut self, start: usize) -> Result<(), LexError> {
        loop {
            let c = self.ws()?;
            match c {
                b'\'' | b'"' => {
                    let (ss, se, v) = self.read_specifier(c)?;
                    self.add_import(ss, se, v, ImportKind::Static, None);
                    self.out.has_module_syntax = true;
                    return Ok(());
                }
                b'{' => self.skip_clause_braces()?,
                b'*' | b',' => self.pos += 1,
                _ if c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c == b'\\' || c >= 0x80 => {
                    let ws = self.pos;
                    let we = self.run_end(ws);
                    self.pos = we;
                    if &self.s[ws..we] == b"from" {
                        let c2 = self.ws()?;
                        if c2 == b'\'' || c2 == b'"' {
                            let (ss, se, v) = self.read_specifier(c2)?;
                            self.add_import(ss, se, v, ImportKind::Static, None);
                            self.out.has_module_syntax = true;
                            return Ok(());
                        }
                    }
                }
                _ => {
                    // Not something we understand; treat `import` as a plain token.
                    self.pos = start + 5;
                    return Ok(());
                }
            }
        }
    }

    fn kw_export(&mut self, start: usize) -> Result<(), LexError> {
        let kw_last = start + 5;
        self.pos = start + 6;
        let c = self.ws()?;
        let ws_between = self.pos > start + 6;
        match c {
            b'{' => {
                self.out.has_module_syntax = true;
                self.skip_clause_braces()?;
                let close = self.pos - 1;
                self.ws()?;
                if self.word_at(self.pos, b"from") {
                    self.pos += 4;
                    let c2 = self.ws()?;
                    if c2 == b'\'' || c2 == b'"' {
                        let (ss, se, v) = self.read_specifier(c2)?;
                        self.add_import(ss, se, v, ImportKind::ExportFrom, None);
                        return Ok(());
                    }
                }
                // `export { a, b }` — behaves like the end of a statement.
                self.pos = close;
                self.last_popped = Some(Open { kind: Kind::Brace, prev: None, func: false, class: false });
                Ok(())
            }
            b'*' => {
                self.out.has_module_syntax = true;
                self.pos += 1;
                self.ws()?;
                if self.word_at(self.pos, b"as") {
                    self.pos += 2;
                    let c2 = self.ws()?;
                    if c2 == b'\'' || c2 == b'"' {
                        self.string(c2)?;
                        self.pos += 1;
                    } else {
                        self.pos = self.run_end(self.pos);
                    }
                }
                self.ws()?;
                if self.word_at(self.pos, b"from") {
                    self.pos += 4;
                    let c2 = self.ws()?;
                    if c2 == b'\'' || c2 == b'"' {
                        let (ss, se, v) = self.read_specifier(c2)?;
                        self.add_import(ss, se, v, ImportKind::ExportFrom, None);
                        return Ok(());
                    }
                }
                self.pos = kw_last;
                Ok(())
            }
            b'@' => {
                self.out.has_module_syntax = true;
                self.pos = kw_last;
                Ok(())
            }
            _ => {
                if ws_between {
                    let p = self.pos;
                    let e = self.run_end(p);
                    if matches!(
                        &self.s[p..e],
                        b"default" | b"var" | b"let" | b"const" | b"function" | b"async" | b"class"
                    ) {
                        self.out.has_module_syntax = true;
                    }
                }
                self.pos = kw_last;
                Ok(())
            }
        }
    }
}

/// Decode a no-substitution template literal (with backticks) to its cooked value.
fn decode_template(lit: &[u8]) -> Option<String> {
    // Normalise raw line terminators and reuse the string decoder by
    // converting raw CR/LF to escaped forms.
    let inner = &lit[1..lit.len() - 1];
    let mut buf = Vec::with_capacity(lit.len() + 8);
    buf.push(b'"');
    let mut i = 0;
    while i < inner.len() {
        let b = inner[i];
        match b {
            b'\\' => {
                buf.push(b'\\');
                if inner.get(i + 1) == Some(&b'\r') && inner.get(i + 2) == Some(&b'\n') {
                    buf.extend_from_slice(b"\r\n");
                    i += 3;
                    continue;
                }
                if i + 1 < inner.len() {
                    buf.push(inner[i + 1]);
                }
                i += 2;
            }
            b'\r' => {
                buf.extend_from_slice(b"\\n");
                if inner.get(i + 1) == Some(&b'\n') {
                    i += 1;
                }
                i += 1;
            }
            b'\n' => {
                buf.extend_from_slice(b"\\n");
                i += 1;
            }
            b'"' => {
                buf.extend_from_slice(b"\\\"");
                i += 1;
            }
            _ => {
                buf.push(b);
                i += 1;
            }
        }
    }
    buf.push(b'"');
    decode_string_lossy(&buf).ok()
}
