//! CommonJS named-export detection: a faithful port of Node's
//! cjs-module-lexer (https://github.com/nodejs/cjs-module-lexer, MIT,
//! Guy Bedford) `lexer.js`, operating on UTF-8 bytes instead of UTF-16 units.
//!
//! The control flow intentionally mirrors the original (including its
//! quirks) so results match what Node.js computes for ESM->CJS interop.

use std::collections::{HashMap, HashSet};

use crate::scan::{decode_char_at, decode_string_strict, is_ident_part, is_ident_start};

const STACK_DEPTH: usize = 2048;

#[derive(Clone, Copy, PartialEq, Eq)]
enum RequireType {
    Import,
    ExportAssign,
    ExportStar,
}

/// Lexing failed (syntax error, ESM syntax, nesting limit). Node treats this
/// as "no named exports".
#[derive(Debug)]
pub(crate) struct Fail;

type R<T> = Result<T, Fail>;

#[derive(Default)]
struct OrderedSet {
    items: Vec<String>,
    seen: HashSet<String>,
}

impl OrderedSet {
    fn add(&mut self, v: Option<String>) {
        if let Some(v) = v {
            if !self.seen.contains(&v) {
                self.seen.insert(v.clone());
                self.items.push(v);
            }
        }
    }
    fn len(&self) -> usize {
        self.items.len()
    }
}

struct Cjs<'a> {
    s: &'a [u8],
    pos: isize,
    end: isize,
    open_token_depth: usize,
    template_depth: isize,
    last_token_pos: isize,
    last_slash_was_division: bool,
    template_stack: Vec<isize>,
    template_stack_depth: usize,
    open_token_pos_stack: Vec<isize>,
    open_class_pos_stack: Vec<bool>,
    next_brace_is_class: bool,
    star_export_map: HashMap<String, Option<String>>,
    last_star_export_specifier: Option<String>,
    exports: OrderedSet,
    unsafe_getters: HashSet<String>,
    reexports: OrderedSet,
}

pub(crate) fn parse(src: &str) -> R<(Vec<String>, Vec<String>)> {
    let mut c = Cjs {
        s: src.as_bytes(),
        pos: -1,
        end: src.len() as isize - 1,
        open_token_depth: 0,
        template_depth: -1,
        last_token_pos: -1,
        last_slash_was_division: false,
        template_stack: vec![0; STACK_DEPTH + 1],
        template_stack_depth: 0,
        open_token_pos_stack: vec![0; STACK_DEPTH + 1],
        open_class_pos_stack: vec![false; STACK_DEPTH + 1],
        next_brace_is_class: false,
        star_export_map: HashMap::new(),
        last_star_export_specifier: None,
        exports: OrderedSet::default(),
        unsafe_getters: HashSet::new(),
        reexports: OrderedSet::default(),
    };
    c.parse_source()?;
    let exports = c.exports.items.into_iter().filter(|e| !c.unsafe_getters.contains(e)).collect();
    Ok((exports, c.reexports.items))
}

fn decode(s: &[u8]) -> Option<String> {
    if s.first() == Some(&b'"') || s.first() == Some(&b'\'') {
        decode_string_strict(s)
    } else {
        Some(String::from_utf8_lossy(s).into_owned())
    }
}

#[inline]
fn is_br(c: u32) -> bool {
    c == 13 || c == 10
}
#[inline]
fn is_br_or_ws(c: u32) -> bool {
    (c > 8 && c < 14) || c == 32 || c == 160
}
#[inline]
fn is_punctuator(ch: u32) -> bool {
    ch == 33
        || ch == 37
        || ch == 38
        || (ch > 39 && ch < 48)
        || (ch > 57 && ch < 64)
        || ch == 91
        || ch == 93
        || ch == 94
        || (ch > 122 && ch < 127)
}
#[inline]
fn is_br_or_ws_or_punctuator_not_dot(c: u32) -> bool {
    (c > 8 && c < 14) || c == 32 || c == 160 || (is_punctuator(c) && c != 46)
}
#[inline]
fn is_expression_punctuator(ch: u32) -> bool {
    ch == 33
        || ch == 37
        || ch == 38
        || (ch > 39 && ch < 47 && ch != 41)
        || (ch > 57 && ch < 64)
        || ch == 91
        || ch == 94
        || (ch > 122 && ch < 127 && ch != 125)
}
#[inline]
fn is_token_run_char(ch: u32) -> bool {
    let lower = ch | 32;
    (97..=122).contains(&lower)
        || (48..=57).contains(&ch)
        || ch == 36
        || ch == 95
        || ch == 92
        || (ch > 127 && ch != 160)
}

const NON_ASCII: u32 = 0x100;

impl<'a> Cjs<'a> {
    /// charCodeAt emulation over UTF-8: ASCII bytes as-is; both bytes of
    /// U+00A0 report 160; any other non-ASCII byte reports a generic
    /// non-ASCII value; out of range reports 0 (stands in for NaN).
    #[inline]
    fn cc(&self, i: isize) -> u32 {
        if i < 0 || i as usize >= self.s.len() {
            return 0;
        }
        let i = i as usize;
        let b = self.s[i];
        if b < 0x80 {
            return b as u32;
        }
        if b == 0xC2 && self.s.get(i + 1) == Some(&0xA0) {
            return 160;
        }
        if b == 0xA0 && i > 0 && self.s[i - 1] == 0xC2 {
            return 160;
        }
        NON_ASCII
    }

    /// JS `source.startsWith(str, p)` (position clamped to >= 0).
    #[inline]
    fn sw(&self, w: &[u8], p: isize) -> bool {
        let p = if p < 0 { 0 } else { p as usize };
        self.s.len() >= p + w.len() && &self.s[p..p + w.len()] == w
    }

    #[inline]
    fn slice(&self, a: isize, b: isize) -> &'a [u8] {
        let len = self.s.len() as isize;
        let a = a.clamp(0, len) as usize;
        let b = b.clamp(0, len) as usize;
        if a >= b {
            &self.s[0..0]
        } else {
            &self.s[a..b]
        }
    }

    /// `pos++ < end`
    #[inline]
    fn adv(&mut self) -> bool {
        let r = self.pos < self.end;
        self.pos += 1;
        r
    }

    fn push_open_token(&mut self, token_pos: isize) -> R<()> {
        if self.open_token_depth == STACK_DEPTH {
            return Err(Fail);
        }
        self.open_token_pos_stack[self.open_token_depth] = token_pos;
        self.open_token_depth += 1;
        Ok(())
    }

    fn push_template(&mut self) -> R<()> {
        if self.template_stack_depth == STACK_DEPTH || self.open_token_depth == STACK_DEPTH {
            return Err(Fail);
        }
        self.template_stack[self.template_stack_depth] = self.template_depth;
        self.template_stack_depth += 1;
        self.open_token_depth += 1;
        self.template_depth = self.open_token_depth as isize;
        Ok(())
    }

    fn parse_source(&mut self) -> R<()> {
        self.pos = -1;
        // Handle #!
        if self.cc(0) == 35 && self.cc(1) == 33 {
            if self.s.len() == 2 {
                return Ok(());
            }
            self.pos += 2;
            while self.adv() {
                let ch = self.cc(self.pos);
                if ch == 10 || ch == 13 {
                    break;
                }
            }
        }

        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 32 || (ch < 14 && ch > 8) {
                continue;
            }

            if self.open_token_depth == 0 {
                match ch {
                    105 /*i*/ => {
                        if self.sw(b"mport", self.pos + 1) && self.keyword_start(self.pos) {
                            self.throw_if_import_statement()?;
                        }
                        self.skip_token_run();
                        self.last_token_pos = self.pos;
                        continue;
                    }
                    114 /*r*/ => {
                        let start_pos = self.pos;
                        if self.try_parse_require(RequireType::Import)? && self.keyword_start(start_pos) {
                            self.try_backtrack_add_star_export_binding(start_pos - 1);
                        }
                        self.skip_token_run();
                        self.last_token_pos = self.pos;
                        continue;
                    }
                    95 /*_*/ => {
                        if self.sw(b"interopRequireWildcard", self.pos + 1)
                            && (self.keyword_start(self.pos) || self.cc(self.pos - 1) == 46)
                        {
                            let start_pos = self.pos;
                            self.pos += 23;
                            if self.cc(self.pos) == 40 {
                                self.pos += 1;
                                self.push_open_token(self.last_token_pos)?;
                                if self.try_parse_require(RequireType::Import)? && self.keyword_start(start_pos) {
                                    self.try_backtrack_add_star_export_binding(start_pos - 1);
                                }
                            }
                        } else if self.sw(b"_export", self.pos + 1)
                            && (self.keyword_start(self.pos) || self.cc(self.pos - 1) == 46)
                        {
                            self.pos += 8;
                            if self.sw(b"Star", self.pos) {
                                self.pos += 4;
                            }
                            if self.cc(self.pos) == 40 {
                                self.push_open_token(self.last_token_pos)?;
                                if self.cc(self.pos + 1) == 114 {
                                    self.pos += 1;
                                    self.try_parse_require(RequireType::ExportStar)?;
                                }
                            }
                        }
                        self.skip_token_run();
                        self.last_token_pos = self.pos;
                        continue;
                    }
                    _ => {}
                }
            }

            match ch {
                101 /*e*/ => {
                    if self.sw(b"xport", self.pos + 1) && self.keyword_start(self.pos) {
                        if self.cc(self.pos + 6) == 115 {
                            self.try_parse_exports_dot_assign(false)?;
                        } else if self.open_token_depth == 0 {
                            self.throw_if_export_statement()?;
                        }
                    }
                    self.skip_token_run();
                }
                99 /*c*/ => {
                    if self.cc(self.pos + 1) == 108
                        && self.keyword_start(self.pos)
                        && self.sw(b"ass", self.pos + 2)
                        && is_br_or_ws(self.cc(self.pos + 5))
                    {
                        self.next_brace_is_class = true;
                    }
                    self.skip_token_run();
                }
                109 /*m*/ => {
                    if self.sw(b"odule", self.pos + 1) && self.keyword_start(self.pos) {
                        self.try_parse_module_exports_dot_assign()?;
                    }
                    self.skip_token_run();
                }
                79 /*O*/ => {
                    if self.sw(b"bject", self.pos + 1) && self.keyword_start(self.pos) {
                        let keys = self.open_token_depth == 0;
                        self.try_parse_object_define_or_keys(keys)?;
                    }
                    self.skip_token_run();
                }
                40 /*(*/ => self.push_open_token(self.last_token_pos)?,
                41 /*)*/ => {
                    if self.open_token_depth == 0 {
                        return Err(Fail);
                    }
                    self.open_token_depth -= 1;
                }
                123 /*{*/ => {
                    self.push_open_token(self.last_token_pos)?;
                    self.open_class_pos_stack[self.open_token_depth - 1] = self.next_brace_is_class;
                    self.next_brace_is_class = false;
                }
                125 /*}*/ => {
                    if self.open_token_depth == 0 {
                        return Err(Fail);
                    }
                    let old = self.open_token_depth as isize;
                    self.open_token_depth -= 1;
                    if old == self.template_depth {
                        self.template_stack_depth -= 1;
                        self.template_depth = self.template_stack[self.template_stack_depth];
                        self.template_string()?;
                    } else if self.template_depth != -1 && (self.open_token_depth as isize) < self.template_depth {
                        return Err(Fail);
                    }
                }
                39 | 34 => self.string_literal(ch)?,
                47 /* slash */ => {
                    let next_ch = self.cc(self.pos + 1);
                    if next_ch == 47 {
                        self.line_comment();
                        continue;
                    } else if next_ch == 42 {
                        self.block_comment();
                        continue;
                    } else {
                        let ltp = self.last_token_pos;
                        let last_token = self.cc(ltp);
                        let otp = self.open_token_pos_stack[self.open_token_depth];
                        if (is_expression_punctuator(last_token)
                            && !(last_token == 46 && (self.cc(ltp - 1) >= 48 && self.cc(ltp - 1) <= 57))
                            && !(last_token == 43 && self.cc(ltp - 1) == 43)
                            && !(last_token == 45 && self.cc(ltp - 1) == 45))
                            || (last_token == 41 && self.is_paren_keyword(otp))
                            || (last_token == 125
                                && (self.is_expression_terminator(otp) || self.open_class_pos_stack[self.open_token_depth]))
                            || (last_token == 47 && self.last_slash_was_division)
                            || self.is_expression_keyword(ltp)
                            || last_token == 0
                        {
                            self.regular_expression()?;
                            self.last_slash_was_division = false;
                        } else {
                            self.last_slash_was_division = true;
                        }
                    }
                }
                96 /*`*/ => self.template_string()?,
                _ => {
                    if is_token_run_char(ch) {
                        self.skip_token_run();
                    }
                }
            }
            self.last_token_pos = self.pos;
        }

        if self.template_depth != -1 {
            return Err(Fail);
        }
        if self.open_token_depth != 0 {
            return Err(Fail);
        }
        Ok(())
    }

    fn code_point_at_last(&self, b_pos: isize) -> (u32, isize) {
        // Find the start of the UTF-8 char ending at b_pos.
        if b_pos < 0 || b_pos as usize >= self.s.len() {
            return (0, 1);
        }
        let mut st = b_pos as usize;
        while st > 0 && (self.s[st] & 0xC0) == 0x80 && (b_pos as usize - st) < 3 {
            st -= 1;
        }
        let (c, l) = decode_char_at(self.s, st);
        if st + l != b_pos as usize + 1 {
            return (self.s[b_pos as usize] as u32, 1);
        }
        (c as u32, l as isize)
    }

    fn try_backtrack_add_star_export_binding(&mut self, mut b_pos: isize) {
        while self.cc(b_pos) == 32 && b_pos >= 0 {
            b_pos -= 1;
        }
        if self.cc(b_pos) == 61 {
            b_pos -= 1;
            while self.cc(b_pos) == 32 && b_pos >= 0 {
                b_pos -= 1;
            }
            let id_end = b_pos;
            let mut identifier_start = false;
            loop {
                let (cp, len) = self.code_point_at_last(b_pos);
                if !(cp != 0 && b_pos >= 0) {
                    break;
                }
                if cp == 92 {
                    return;
                }
                let c = char::from_u32(cp).unwrap_or('\u{FFFD}');
                if !is_ident_part(c) {
                    break;
                }
                identifier_start = is_ident_start(c);
                b_pos -= len;
            }
            if identifier_start && self.cc(b_pos) == 32 {
                let star_export_id = String::from_utf8_lossy(self.slice(b_pos + 1, id_end + 1)).into_owned();
                while self.cc(b_pos) == 32 && b_pos >= 0 {
                    b_pos -= 1;
                }
                match self.cc(b_pos) {
                    114 /*r*/ => {
                        if !self.sw(b"va", b_pos - 2) {
                            return;
                        }
                    }
                    116 /*t*/ => {
                        if !self.sw(b"le", b_pos - 2) && !self.sw(b"cons", b_pos - 4) {
                            return;
                        }
                    }
                    _ => return,
                }
                self.star_export_map.insert(star_export_id, self.last_star_export_specifier.clone());
            }
        }
    }

    // `Object.` `prototype.`? hasOwnProperty.call(`  IDENTIFIER `, ` IDENTIFIER$2 `)`
    fn try_parse_object_has_own_property(&mut self, it_id: &[u8]) -> bool {
        let mut ch = self.comment_whitespace();
        if ch != 79 || !self.sw(b"bject", self.pos + 1) {
            return false;
        }
        self.pos += 6;
        ch = self.comment_whitespace();
        if ch != 46 {
            return false;
        }
        self.pos += 1;
        ch = self.comment_whitespace();
        if ch == 112 {
            if !self.sw(b"rototype", self.pos + 1) {
                return false;
            }
            self.pos += 9;
            ch = self.comment_whitespace();
            if ch != 46 {
                return false;
            }
            self.pos += 1;
            ch = self.comment_whitespace();
        }
        if ch != 104 || !self.sw(b"asOwnProperty", self.pos + 1) {
            return false;
        }
        self.pos += 14;
        ch = self.comment_whitespace();
        if ch != 46 {
            return false;
        }
        self.pos += 1;
        ch = self.comment_whitespace();
        if ch != 99 || !self.sw(b"all", self.pos + 1) {
            return false;
        }
        self.pos += 4;
        ch = self.comment_whitespace();
        if ch != 40 {
            return false;
        }
        self.pos += 1;
        self.comment_whitespace();
        if !self.identifier() {
            return false;
        }
        ch = self.comment_whitespace();
        if ch != 44 {
            return false;
        }
        self.pos += 1;
        self.comment_whitespace();
        if !self.sw(it_id, self.pos) {
            return false;
        }
        self.pos += it_id.len() as isize;
        ch = self.comment_whitespace();
        if ch != 41 {
            return false;
        }
        self.pos += 1;
        true
    }

    fn try_parse_object_define_or_keys(&mut self, keys: bool) -> R<()> {
        self.pos += 6;
        let mut revert_pos = self.pos - 1;
        let mut ch = self.comment_whitespace();
        if ch == 46 {
            self.pos += 1;
            ch = self.comment_whitespace();
            if ch == 100 && self.sw(b"efineProperty", self.pos + 1) {
                let mut expt: Option<&'a [u8]> = None;
                #[allow(clippy::never_loop)]
                loop {
                    self.pos += 14;
                    revert_pos = self.pos - 1;
                    ch = self.comment_whitespace();
                    if ch != 40 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if !self.read_exports_or_module_dot_exports(ch) {
                        break;
                    }
                    ch = self.comment_whitespace();
                    if ch != 44 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 39 && ch != 34 {
                        break;
                    }
                    let export_pos = self.pos;
                    self.string_literal(ch)?;
                    self.pos += 1;
                    expt = Some(self.slice(export_pos, self.pos));
                    ch = self.comment_whitespace();
                    if ch != 44 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 123 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch == 101 {
                        if !self.sw(b"numerable", self.pos + 1) {
                            break;
                        }
                        self.pos += 10;
                        ch = self.comment_whitespace();
                        if ch != 58 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 116 || !self.sw(b"rue", self.pos + 1) {
                            break;
                        }
                        self.pos += 4;
                        ch = self.comment_whitespace();
                        if ch != 44 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                    }
                    if ch == 118 {
                        if !self.sw(b"alue", self.pos + 1) {
                            break;
                        }
                        self.pos += 5;
                        ch = self.comment_whitespace();
                        if ch != 58 {
                            break;
                        }
                        self.exports.add(decode(expt.unwrap()));
                        self.pos = revert_pos;
                        return Ok(());
                    } else if ch == 103 {
                        if !self.sw(b"et", self.pos + 1) {
                            break;
                        }
                        self.pos += 3;
                        ch = self.comment_whitespace();
                        if ch == 58 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                            if ch != 102 {
                                break;
                            }
                            if !self.sw(b"unction", self.pos + 1) {
                                break;
                            }
                            self.pos += 8;
                            let last_pos = self.pos;
                            ch = self.comment_whitespace();
                            if ch != 40 && (last_pos == self.pos || !self.identifier()) {
                                break;
                            }
                            ch = self.comment_whitespace();
                        }
                        if ch != 40 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 41 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 123 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 114 {
                            break;
                        }
                        if !self.sw(b"eturn", self.pos + 1) {
                            break;
                        }
                        self.pos += 6;
                        self.comment_whitespace();
                        if !self.identifier() {
                            break;
                        }
                        ch = self.comment_whitespace();
                        if ch == 46 {
                            self.pos += 1;
                            self.comment_whitespace();
                            if !self.identifier() {
                                break;
                            }
                            ch = self.comment_whitespace();
                        } else if ch == 91 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                            if ch == 39 || ch == 34 {
                                self.string_literal(ch)?;
                            } else {
                                break;
                            }
                            self.pos += 1;
                            ch = self.comment_whitespace();
                            if ch != 93 {
                                break;
                            }
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                        if ch == 59 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                        if ch != 125 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 44 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                        if ch != 125 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 41 {
                            break;
                        }
                        self.exports.add(decode(expt.unwrap()));
                        return Ok(());
                    }
                    break;
                }
                if let Some(e) = expt {
                    if let Some(d) = decode(e) {
                        self.unsafe_getters.insert(d);
                    }
                }
            } else if keys && ch == 107 && self.sw(b"eys", self.pos + 1) {
                #[allow(clippy::never_loop)]
                loop {
                    self.pos += 4;
                    revert_pos = self.pos - 1;
                    ch = self.comment_whitespace();
                    if ch != 40 {
                        break;
                    }
                    self.pos += 1;
                    self.comment_whitespace();
                    let id_start = self.pos;
                    if !self.identifier() {
                        break;
                    }
                    let id = self.slice(id_start, self.pos);
                    ch = self.comment_whitespace();
                    if ch != 41 {
                        break;
                    }

                    revert_pos = self.pos;
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 46 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 102 || !self.sw(b"orEach", self.pos + 1) {
                        break;
                    }
                    self.pos += 7;
                    ch = self.comment_whitespace();
                    revert_pos = self.pos - 1;
                    if ch != 40 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 102 || !self.sw(b"unction", self.pos + 1) {
                        break;
                    }
                    self.pos += 8;
                    ch = self.comment_whitespace();
                    if ch != 40 {
                        break;
                    }
                    self.pos += 1;
                    self.comment_whitespace();
                    let it_id_start = self.pos;
                    if !self.identifier() {
                        break;
                    }
                    let it_id = self.slice(it_id_start, self.pos);
                    ch = self.comment_whitespace();
                    if ch != 41 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 123 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 105 || self.cc(self.pos + 1) != 102 {
                        break;
                    }
                    self.pos += 2;
                    ch = self.comment_whitespace();
                    if ch != 40 {
                        break;
                    }
                    self.pos += 1;
                    self.comment_whitespace();
                    if !self.sw(it_id, self.pos) {
                        break;
                    }
                    self.pos += it_id.len() as isize;
                    ch = self.comment_whitespace();
                    if ch == 61 {
                        if !self.sw(b"==", self.pos + 1) {
                            break;
                        }
                        self.pos += 3;
                        ch = self.comment_whitespace();
                        if ch != 34 && ch != 39 {
                            break;
                        }
                        let mut quot = ch;
                        if !self.sw(b"default", self.pos + 1) {
                            break;
                        }
                        self.pos += 8;
                        ch = self.comment_whitespace();
                        if ch != quot {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 124 || self.cc(self.pos + 1) != 124 {
                            break;
                        }
                        self.pos += 2;
                        self.comment_whitespace();
                        if !self.sw(it_id, self.pos) {
                            break;
                        }
                        self.pos += it_id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 61 || !self.sw(b"==", self.pos + 1) {
                            break;
                        }
                        self.pos += 3;
                        ch = self.comment_whitespace();
                        if ch != 34 && ch != 39 {
                            break;
                        }
                        quot = ch;
                        if !self.sw(b"__esModule", self.pos + 1) {
                            break;
                        }
                        self.pos += 11;
                        ch = self.comment_whitespace();
                        if ch != quot {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 41 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 114 || !self.sw(b"eturn", self.pos + 1) {
                            break;
                        }
                        self.pos += 6;
                        ch = self.comment_whitespace();
                        if ch == 59 {
                            self.pos += 1;
                        }
                        ch = self.comment_whitespace();

                        // `if (`
                        if ch == 105 && self.cc(self.pos + 1) == 102 {
                            let mut in_if = true;
                            self.pos += 2;
                            ch = self.comment_whitespace();
                            if ch != 40 {
                                break;
                            }
                            self.pos += 1;
                            let if_inner_pos = self.pos;
                            if self.try_parse_object_has_own_property(it_id) {
                                ch = self.comment_whitespace();
                                if ch != 41 {
                                    break;
                                }
                                self.pos += 1;
                                ch = self.comment_whitespace();
                                if ch != 114 || !self.sw(b"eturn", self.pos + 1) {
                                    break;
                                }
                                self.pos += 6;
                                ch = self.comment_whitespace();
                                if ch == 59 {
                                    self.pos += 1;
                                }
                                ch = self.comment_whitespace();
                                if ch == 105 && self.cc(self.pos + 1) == 102 {
                                    self.pos += 2;
                                    ch = self.comment_whitespace();
                                    if ch != 40 {
                                        break;
                                    }
                                    self.pos += 1;
                                } else {
                                    in_if = false;
                                }
                            } else {
                                self.pos = if_inner_pos;
                            }

                            if in_if {
                                if !self.sw(it_id, self.pos) {
                                    break;
                                }
                                self.pos += it_id.len() as isize;
                                ch = self.comment_whitespace();
                                if ch != 105 || !self.sw(b"n ", self.pos + 1) {
                                    break;
                                }
                                self.pos += 3;
                                ch = self.comment_whitespace();
                                if !self.read_exports_or_module_dot_exports(ch) {
                                    break;
                                }
                                ch = self.comment_whitespace();
                                if ch != 38 || self.cc(self.pos + 1) != 38 {
                                    break;
                                }
                                self.pos += 2;
                                ch = self.comment_whitespace();
                                if !self.read_exports_or_module_dot_exports(ch) {
                                    break;
                                }
                                ch = self.comment_whitespace();
                                if ch != 91 {
                                    break;
                                }
                                self.pos += 1;
                                self.comment_whitespace();
                                if !self.sw(it_id, self.pos) {
                                    break;
                                }
                                self.pos += it_id.len() as isize;
                                ch = self.comment_whitespace();
                                if ch != 93 {
                                    break;
                                }
                                self.pos += 1;
                                ch = self.comment_whitespace();
                                if ch != 61 || !self.sw(b"==", self.pos + 1) {
                                    break;
                                }
                                self.pos += 3;
                                self.comment_whitespace();
                                if !self.sw(id, self.pos) {
                                    break;
                                }
                                self.pos += id.len() as isize;
                                ch = self.comment_whitespace();
                                if ch != 91 {
                                    break;
                                }
                                self.pos += 1;
                                self.comment_whitespace();
                                if !self.sw(it_id, self.pos) {
                                    break;
                                }
                                self.pos += it_id.len() as isize;
                                ch = self.comment_whitespace();
                                if ch != 93 {
                                    break;
                                }
                                self.pos += 1;
                                ch = self.comment_whitespace();
                                if ch != 41 {
                                    break;
                                }
                                self.pos += 1;
                                ch = self.comment_whitespace();
                                if ch != 114 || !self.sw(b"eturn", self.pos + 1) {
                                    break;
                                }
                                self.pos += 6;
                                ch = self.comment_whitespace();
                                if ch == 59 {
                                    self.pos += 1;
                                }
                                ch = self.comment_whitespace();
                            }
                        }
                    } else if ch == 33 {
                        if !self.sw(b"==", self.pos + 1) {
                            break;
                        }
                        self.pos += 3;
                        ch = self.comment_whitespace();
                        if ch != 34 && ch != 39 {
                            break;
                        }
                        let quot = ch;
                        if !self.sw(b"default", self.pos + 1) {
                            break;
                        }
                        self.pos += 8;
                        ch = self.comment_whitespace();
                        if ch != quot {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 38 {
                            if self.cc(self.pos + 1) != 38 {
                                break;
                            }
                            self.pos += 2;
                            ch = self.comment_whitespace();
                            if ch != 33 {
                                break;
                            }
                            self.pos += 1;
                            ch = self.comment_whitespace();
                            if ch == 79 && self.sw(b"bject", self.pos + 1) && self.cc(self.pos + 6) == 46 {
                                if !self.try_parse_object_has_own_property(it_id) {
                                    break;
                                }
                            } else if self.identifier() {
                                ch = self.comment_whitespace();
                                if ch != 46 {
                                    break;
                                }
                                self.pos += 1;
                                ch = self.comment_whitespace();
                                if ch != 104 || !self.sw(b"asOwnProperty", self.pos + 1) {
                                    break;
                                }
                                self.pos += 14;
                                ch = self.comment_whitespace();
                                if ch != 40 {
                                    break;
                                }
                                self.pos += 1;
                                self.comment_whitespace();
                                if !self.sw(it_id, self.pos) {
                                    break;
                                }
                                self.pos += it_id.len() as isize;
                                ch = self.comment_whitespace();
                                if ch != 41 {
                                    break;
                                }
                                self.pos += 1;
                            } else {
                                break;
                            }
                            ch = self.comment_whitespace();
                        }
                        if ch != 41 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                    } else {
                        break;
                    }

                    // EXPORTS_IDENTIFIER `[` IDENTIFIER$2 `] =` IDENTIFIER$1 `[` IDENTIFIER$2 `]`
                    if self.read_exports_or_module_dot_exports(ch) {
                        ch = self.comment_whitespace();
                        if ch != 91 {
                            break;
                        }
                        self.pos += 1;
                        self.comment_whitespace();
                        if !self.sw(it_id, self.pos) {
                            break;
                        }
                        self.pos += it_id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 93 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 61 {
                            break;
                        }
                        self.pos += 1;
                        self.comment_whitespace();
                        if !self.sw(id, self.pos) {
                            break;
                        }
                        self.pos += id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 91 {
                            break;
                        }
                        self.pos += 1;
                        self.comment_whitespace();
                        if !self.sw(it_id, self.pos) {
                            break;
                        }
                        self.pos += it_id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 93 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 59 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                    } else if ch == 79 {
                        // `Object.defineProperty(` EXPORTS_IDENTIFIER `, ` IDENTIFIER$2 `, { enumerable: true, get: function () { return ` IDENTIFIER$1 `[` IDENTIFIER$2 `]; } })`
                        if self.slice(self.pos + 1, self.pos + 6) != b"bject" {
                            break;
                        }
                        self.pos += 6;
                        ch = self.comment_whitespace();
                        if ch != 46 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 100 || !self.sw(b"efineProperty", self.pos + 1) {
                            break;
                        }
                        self.pos += 14;
                        ch = self.comment_whitespace();
                        if ch != 40 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if !self.read_exports_or_module_dot_exports(ch) {
                            break;
                        }
                        ch = self.comment_whitespace();
                        if ch != 44 {
                            break;
                        }
                        self.pos += 1;
                        self.comment_whitespace();
                        if !self.sw(it_id, self.pos) {
                            break;
                        }
                        self.pos += it_id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 44 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 123 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 101 || !self.sw(b"numerable", self.pos + 1) {
                            break;
                        }
                        self.pos += 10;
                        ch = self.comment_whitespace();
                        if ch != 58 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        // (sic) `&&` as in the original
                        if ch != 116 && !self.sw(b"rue", self.pos + 1) {
                            break;
                        }
                        self.pos += 4;
                        ch = self.comment_whitespace();
                        if ch != 44 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 103 || !self.sw(b"et", self.pos + 1) {
                            break;
                        }
                        self.pos += 3;
                        ch = self.comment_whitespace();
                        if ch == 58 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                            if ch != 102 {
                                break;
                            }
                            if !self.sw(b"unction", self.pos + 1) {
                                break;
                            }
                            self.pos += 8;
                            let last_pos = self.pos;
                            ch = self.comment_whitespace();
                            if ch != 40 && (last_pos == self.pos || !self.identifier()) {
                                break;
                            }
                            ch = self.comment_whitespace();
                        }
                        if ch != 40 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 41 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 123 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 114 || !self.sw(b"eturn", self.pos + 1) {
                            break;
                        }
                        self.pos += 6;
                        self.comment_whitespace();
                        if !self.sw(id, self.pos) {
                            break;
                        }
                        self.pos += id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 91 {
                            break;
                        }
                        self.pos += 1;
                        self.comment_whitespace();
                        if !self.sw(it_id, self.pos) {
                            break;
                        }
                        self.pos += it_id.len() as isize;
                        ch = self.comment_whitespace();
                        if ch != 93 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 59 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                        if ch != 125 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 44 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                        if ch != 125 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch != 41 {
                            break;
                        }
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 59 {
                            self.pos += 1;
                            ch = self.comment_whitespace();
                        }
                    } else {
                        break;
                    }

                    if ch != 125 {
                        break;
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch != 41 {
                        break;
                    }

                    let id_s = String::from_utf8_lossy(id).into_owned();
                    if let Some(Some(spec)) = self.star_export_map.get(&id_s) {
                        if !spec.is_empty() {
                            let spec = spec.clone();
                            self.reexports.add(decode(spec.as_bytes()));
                            self.pos = revert_pos;
                            return Ok(());
                        }
                    }
                    return Ok(());
                }
            }
        }
        self.pos = revert_pos;
        Ok(())
    }

    fn read_exports_or_module_dot_exports(&mut self, mut ch: u32) -> bool {
        let revert_pos = self.pos;
        if ch == 109 && self.sw(b"odule", self.pos + 1) {
            self.pos += 6;
            ch = self.comment_whitespace();
            if ch != 46 {
                self.pos = revert_pos;
                return false;
            }
            self.pos += 1;
            ch = self.comment_whitespace();
        }
        if ch == 101 && self.sw(b"xports", self.pos + 1) {
            self.pos += 7;
            true
        } else {
            self.pos = revert_pos;
            false
        }
    }

    fn try_parse_module_exports_dot_assign(&mut self) -> R<()> {
        self.pos += 6;
        let revert_pos = self.pos - 1;
        let mut ch = self.comment_whitespace();
        if ch == 46 {
            self.pos += 1;
            ch = self.comment_whitespace();
            if ch == 101 && self.sw(b"xports", self.pos + 1) {
                return self.try_parse_exports_dot_assign(true);
            }
        }
        self.pos = revert_pos;
        Ok(())
    }

    fn try_parse_exports_dot_assign(&mut self, assign: bool) -> R<()> {
        self.pos += 7;
        let revert_pos = self.pos - 1;
        let mut ch = self.comment_whitespace();
        match ch {
            46 /*.*/ => {
                self.pos += 1;
                self.comment_whitespace();
                let start_pos = self.pos;
                if self.identifier() {
                    let end_pos = self.pos;
                    ch = self.comment_whitespace();
                    if ch == 61 {
                        let v = decode(self.slice(start_pos, end_pos));
                        self.exports.add(v);
                        return Ok(());
                    }
                }
            }
            91 /*[*/ => {
                self.pos += 1;
                ch = self.comment_whitespace();
                if ch == 39 || ch == 34 {
                    let start_pos = self.pos;
                    self.string_literal(ch)?;
                    self.pos += 1;
                    let end_pos = self.pos;
                    ch = self.comment_whitespace();
                    if ch == 93 {
                        self.pos += 1;
                        ch = self.comment_whitespace();
                        if ch == 61 {
                            let v = decode(self.slice(start_pos, end_pos));
                            self.exports.add(v);
                        }
                    }
                }
            }
            61
                if assign => {
                    if self.reexports.len() > 0 {
                        self.reexports = OrderedSet::default();
                    }
                    self.pos += 1;
                    ch = self.comment_whitespace();
                    if ch == 123 {
                        self.try_parse_literal_exports()?;
                        return Ok(());
                    }
                    if ch == 114 {
                        self.try_parse_require(RequireType::ExportAssign)?;
                    }
                }
            _ => {}
        }
        self.pos = revert_pos;
        Ok(())
    }

    fn try_parse_require(&mut self, require_type: RequireType) -> R<bool> {
        let revert_pos = self.pos;
        if self.sw(b"equire", self.pos + 1) {
            self.pos += 7;
            let mut ch = self.comment_whitespace();
            if ch == 40 {
                self.pos += 1;
                ch = self.comment_whitespace();
                let reexport_start = self.pos;
                if ch == 39 || ch == 34 {
                    self.string_literal(ch)?;
                    self.pos += 1;
                    let reexport_end = self.pos;
                    ch = self.comment_whitespace();
                    if ch == 41 {
                        let v = decode(self.slice(reexport_start, reexport_end));
                        match require_type {
                            RequireType::ExportAssign | RequireType::ExportStar => self.reexports.add(v),
                            RequireType::Import => self.last_star_export_specifier = v,
                        }
                        return Ok(true);
                    }
                }
            }
            self.pos = revert_pos;
        }
        Ok(false)
    }

    fn try_parse_literal_exports(&mut self) -> R<()> {
        let revert_pos = self.pos - 1;
        while self.adv() {
            let mut ch = self.comment_whitespace();
            let start_pos = self.pos;
            if self.identifier() {
                let end_pos = self.pos;
                ch = self.comment_whitespace();
                if ch == 58 {
                    self.pos += 1;
                    self.comment_whitespace();
                    if !self.identifier() {
                        self.pos = revert_pos;
                        return Ok(());
                    }
                    ch = self.cc(self.pos);
                }
                let v = decode(self.slice(start_pos, end_pos));
                self.exports.add(v);
            } else if ch == 46 && self.sw(b"..", self.pos + 1) {
                self.pos += 3;
                if self.cc(self.pos) == 114 && self.try_parse_require(RequireType::ExportAssign)? {
                    self.pos += 1;
                } else if !self.identifier() {
                    self.pos = revert_pos;
                    return Ok(());
                }
                ch = self.comment_whitespace();
            } else if ch == 39 || ch == 34 {
                let start_pos = self.pos;
                self.string_literal(ch)?;
                self.pos += 1;
                let end_pos = self.pos;
                ch = self.comment_whitespace();
                if ch == 58 {
                    self.pos += 1;
                    self.comment_whitespace();
                    if !self.identifier() {
                        self.pos = revert_pos;
                        return Ok(());
                    }
                    ch = self.cc(self.pos);
                    let v = decode(self.slice(start_pos, end_pos));
                    self.exports.add(v);
                }
            } else {
                self.pos = revert_pos;
                return Ok(());
            }

            if ch == 125 {
                return Ok(());
            }
            if ch != 44 {
                self.pos = revert_pos;
                return Ok(());
            }
        }
        Ok(())
    }

    fn identifier(&mut self) -> bool {
        if self.pos < 0 || self.pos as usize >= self.s.len() {
            return false;
        }
        let (c, l) = decode_char_at(self.s, self.pos as usize);
        if c == '\0' || !is_ident_start(c) {
            return false;
        }
        self.pos += l as isize;
        while (self.pos as usize) < self.s.len() {
            let (c, l) = decode_char_at(self.s, self.pos as usize);
            if c == '\0' {
                break;
            }
            if is_ident_part(c) {
                self.pos += l as isize;
            } else {
                break;
            }
        }
        true
    }

    fn throw_if_import_statement(&mut self) -> R<()> {
        let start_pos = self.pos;
        self.pos += 6;
        let ch = self.comment_whitespace();
        match ch {
            40 /*(*/ => {
                self.push_open_token(start_pos)?;
                Ok(())
            }
            46 /*.*/ => Err(Fail),
            34 | 39 | 123 | 42 => {
                if self.open_token_depth != 0 {
                    self.pos -= 1;
                    return Ok(());
                }
                Err(Fail)
            }
            _ => {
                if self.pos == start_pos + 6 {
                    return Ok(());
                }
                if self.open_token_depth != 0 {
                    self.pos -= 1;
                    return Ok(());
                }
                Err(Fail)
            }
        }
    }

    fn throw_if_export_statement(&mut self) -> R<()> {
        self.pos += 6;
        let cur_pos = self.pos;
        let ch = self.comment_whitespace();
        if self.pos == cur_pos && !is_punctuator(ch) {
            return Ok(());
        }
        Err(Fail)
    }

    fn comment_whitespace(&mut self) -> u32 {
        let mut ch;
        loop {
            ch = self.cc(self.pos);
            if ch == 47 {
                let next_ch = self.cc(self.pos + 1);
                if next_ch == 47 {
                    self.line_comment();
                } else if next_ch == 42 {
                    self.block_comment();
                } else {
                    return ch;
                }
            } else if !is_br_or_ws(ch) {
                return ch;
            }
            if !self.adv() {
                break;
            }
        }
        ch
    }

    fn template_string(&mut self) -> R<()> {
        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 36 && self.cc(self.pos + 1) == 123 {
                self.pos += 1;
                self.push_template()?;
                return Ok(());
            }
            if ch == 96 {
                return Ok(());
            }
            if ch == 92 {
                self.pos += 1;
            }
        }
        Err(Fail)
    }

    fn block_comment(&mut self) {
        self.pos += 1;
        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 42 && self.cc(self.pos + 1) == 47 {
                self.pos += 1;
                return;
            }
        }
    }

    fn line_comment(&mut self) {
        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 10 || ch == 13 {
                return;
            }
        }
    }

    fn string_literal(&mut self, quote: u32) -> R<()> {
        while self.adv() {
            let mut ch = self.cc(self.pos);
            if ch == quote {
                return Ok(());
            }
            if ch == 92 {
                self.pos += 1;
                ch = self.cc(self.pos);
                if ch == 13 && self.cc(self.pos + 1) == 10 {
                    self.pos += 1;
                }
            } else if is_br(ch) {
                break;
            }
        }
        Err(Fail)
    }

    fn regex_character_class(&mut self) -> R<u32> {
        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 93 {
                return Ok(ch);
            }
            if ch == 92 {
                self.pos += 1;
            } else if ch == 10 || ch == 13 {
                break;
            }
        }
        Err(Fail)
    }

    fn regular_expression(&mut self) -> R<()> {
        while self.adv() {
            let ch = self.cc(self.pos);
            if ch == 47 {
                return Ok(());
            }
            if ch == 91 {
                self.regex_character_class()?;
            } else if ch == 92 {
                self.pos += 1;
            } else if ch == 10 || ch == 13 {
                break;
            }
        }
        Err(Fail)
    }

    fn skip_token_run(&mut self) {
        if !is_token_run_char(self.cc(self.pos)) {
            return;
        }
        while is_token_run_char(self.cc(self.pos + 1)) {
            self.pos += 1;
        }
    }

    fn keyword_start(&self, pos: isize) -> bool {
        pos == 0 || is_br_or_ws_or_punctuator_not_dot(self.cc(pos - 1))
    }

    fn read_preceding_keyword(&self, pos: isize, m: &[u8]) -> bool {
        let ml = m.len() as isize;
        if pos < ml - 1 {
            return false;
        }
        self.sw(m, pos - ml + 1) && (pos == 0 || is_br_or_ws_or_punctuator_not_dot(self.cc(pos - ml)))
    }

    fn read_preceding_keyword1(&self, pos: isize, ch: u32) -> bool {
        self.cc(pos) == ch && (pos == 0 || is_br_or_ws_or_punctuator_not_dot(self.cc(pos - 1)))
    }

    fn is_expression_keyword(&self, pos: isize) -> bool {
        match self.cc(pos) {
            100 /*d*/ => match self.cc(pos - 1) {
                105 => self.read_preceding_keyword(pos - 2, b"vo"),
                108 => self.read_preceding_keyword(pos - 2, b"yie"),
                _ => false,
            },
            101 /*e*/ => match self.cc(pos - 1) {
                115 => match self.cc(pos - 2) {
                    108 => self.read_preceding_keyword1(pos - 3, 101),
                    97 => self.read_preceding_keyword1(pos - 3, 99),
                    _ => false,
                },
                116 => self.read_preceding_keyword(pos - 2, b"dele"),
                _ => false,
            },
            102 /*f*/ => {
                if self.cc(pos - 1) != 111 || self.cc(pos - 2) != 101 {
                    return false;
                }
                match self.cc(pos - 3) {
                    99 => self.read_preceding_keyword(pos - 4, b"instan"),
                    112 => self.read_preceding_keyword(pos - 4, b"ty"),
                    _ => false,
                }
            }
            110 /*n*/ => self.read_preceding_keyword1(pos - 1, 105) || self.read_preceding_keyword(pos - 1, b"retur"),
            111 /*o*/ => self.read_preceding_keyword1(pos - 1, 100),
            114 /*r*/ => self.read_preceding_keyword(pos - 1, b"debugge"),
            116 /*t*/ => self.read_preceding_keyword(pos - 1, b"awai"),
            119 /*w*/ => match self.cc(pos - 1) {
                101 => self.read_preceding_keyword1(pos - 2, 110),
                111 => self.read_preceding_keyword(pos - 2, b"thr"),
                _ => false,
            },
            _ => false,
        }
    }

    fn is_paren_keyword(&self, cur_pos: isize) -> bool {
        (self.cc(cur_pos) == 101 && self.sw(b"whil", cur_pos - 4))
            || (self.cc(cur_pos) == 114 && self.sw(b"fo", cur_pos - 2))
            || (self.cc(cur_pos - 1) == 105 && self.cc(cur_pos) == 102)
    }

    fn is_expression_terminator(&self, cur_pos: isize) -> bool {
        match self.cc(cur_pos) {
            62 => self.cc(cur_pos - 1) == 61,
            59 | 41 => true,
            104 => self.sw(b"catc", cur_pos - 4),
            121 => self.sw(b"finall", cur_pos - 6),
            101 => self.sw(b"els", cur_pos - 3),
            _ => false,
        }
    }
}
