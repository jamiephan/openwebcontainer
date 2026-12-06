//! `awk` — a POSIX-ish awk (roughly busybox / one-true-awk level).
//!
//! Lexer -> recursive-descent parser -> AST -> async tree-walking interpreter. All I/O goes through
//! the [`AwkIo`] trait so the interpreter can be unit-tested without a kernel; [`awk_main`] drives it
//! with a kernel-backed implementation (streaming stdin, `sh -c` children for pipes and `system()`).

use crate::kernel::io::{OpenFile, Pipe};
use crate::kernel::{Ctx, Pid, SpawnOpts};
use futures::future::LocalBoxFuture;
use regex_lite::Regex;
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::rc::Rc;

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum Value {
    Uninit,
    Num(f64),
    Str(Rc<str>),
    /// A string from input that looks numeric ("strnum"): compares numerically.
    StrNum(Rc<str>, f64),
}

impl Value {
    fn num(&self) -> f64 {
        match self {
            Value::Uninit => 0.0,
            Value::Num(n) | Value::StrNum(_, n) => *n,
            Value::Str(s) => strtod(s).0,
        }
    }
    fn is_numeric(&self) -> bool {
        !matches!(self, Value::Str(_))
    }
    fn truthy(&self) -> bool {
        match self {
            Value::Uninit => false,
            Value::Num(n) | Value::StrNum(_, n) => *n != 0.0,
            Value::Str(s) => !s.is_empty(),
        }
    }
    fn input(s: &str) -> Value {
        match looks_numeric(s) {
            Some(n) => Value::StrNum(s.into(), n),
            None => Value::Str(s.into()),
        }
    }
    fn input_rc(s: Rc<str>) -> Value {
        match looks_numeric(&s) {
            Some(n) => Value::StrNum(s, n),
            None => Value::Str(s),
        }
    }
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'\x0b' | b'\x0c')
}

/// Parse the longest numeric prefix (like `strtod`); returns (value, bytes consumed, 0 = none).
fn strtod(s: &str) -> (f64, usize) {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && is_ws(b[i]) {
        i += 1;
    }
    let start = i;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let ds = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut nd = i - ds;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let fs = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        nd += i - fs;
    }
    if nd == 0 {
        return (0.0, 0);
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        if j < b.len() && b[j].is_ascii_digit() {
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            i = j;
        }
    }
    (s[start..i].parse().unwrap_or(0.0), i)
}

fn looks_numeric(s: &str) -> Option<f64> {
    let (n, len) = strtod(s);
    if len == 0 || !s.as_bytes()[len..].iter().all(|&b| is_ws(b)) {
        return None;
    }
    Some(n)
}

/// Number -> string conversion (CONVFMT / OFMT); integral values print as integers.
fn num_to_str(n: f64, fmt: &str) -> String {
    if n == n.trunc() && n.abs() < 9.0e18 {
        return format!("{}", n as i64);
    }
    if n.is_nan() {
        return "nan".into();
    }
    if n.is_infinite() {
        return if n < 0.0 { "-inf".into() } else { "inf".into() };
    }
    format(fmt, &[Value::Num(n)], "%.6g")
}

fn val_str(v: &Value, convfmt: &str) -> Rc<str> {
    match v {
        Value::Uninit => Rc::from(""),
        Value::Num(n) => Rc::from(num_to_str(*n, convfmt)),
        Value::Str(s) | Value::StrNum(s, _) => s.clone(),
    }
}

fn char_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().count()
    }
}

/// Byte offset -> 0-based char index.
fn char_idx(s: &str, byte: usize) -> usize {
    if s.is_ascii() {
        byte
    } else {
        s[..byte].chars().count()
    }
}

/// Substring by 0-based char range [a, b).
fn char_slice(s: &str, a: usize, b: usize) -> &str {
    if s.is_ascii() {
        return &s[a.min(s.len())..b.min(s.len())];
    }
    let mut it = s.char_indices().map(|(i, _)| i).chain(std::iter::once(s.len()));
    let start = it.nth(a).unwrap_or(s.len());
    let end = if b > a { it.nth(b - a - 1).unwrap_or(s.len()) } else { start };
    &s[start..end]
}

// ---------------------------------------------------------------------------
// printf
// ---------------------------------------------------------------------------

struct Spec {
    minus: bool,
    plus: bool,
    space: bool,
    alt: bool,
    zero: bool,
    width: usize,
    prec: Option<usize>,
}

fn pad(out: &mut String, prefix: &str, body: &str, sp: &Spec, zero_ok: bool) {
    let len = prefix.chars().count() + body.chars().count();
    if len >= sp.width {
        out.push_str(prefix);
        out.push_str(body);
        return;
    }
    let fill = sp.width - len;
    if sp.minus {
        out.push_str(prefix);
        out.push_str(body);
        out.extend(std::iter::repeat_n(' ', fill));
    } else if sp.zero && zero_ok {
        out.push_str(prefix);
        out.extend(std::iter::repeat_n('0', fill));
        out.push_str(body);
    } else {
        out.extend(std::iter::repeat_n(' ', fill));
        out.push_str(prefix);
        out.push_str(body);
    }
}

fn fmt_e(v: f64, p: usize, upper: bool) -> String {
    let s = format!("{:.*e}", p, v);
    let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
    let e: i32 = e.parse().unwrap_or(0);
    format!("{}{}{}{:02}", m, if upper { 'E' } else { 'e' }, if e < 0 { '-' } else { '+' }, e.abs())
}

fn fmt_g(v: f64, p: usize, alt: bool, upper: bool) -> String {
    let p = p.max(1);
    let x = if v == 0.0 {
        0
    } else {
        let s = format!("{:.*e}", p - 1, v);
        s.split_once('e').and_then(|(_, e)| e.parse::<i32>().ok()).unwrap_or(0)
    };
    let mut s =
        if x < -4 || x >= p as i32 { fmt_e(v, p - 1, upper) } else { format!("{:.*}", (p as i32 - 1 - x) as usize, v) };
    if !alt && s.contains('.') {
        let epos = s.find(['e', 'E']).unwrap_or(s.len());
        let (m, e) = s.split_at(epos);
        let m = m.trim_end_matches('0').trim_end_matches('.');
        s = format!("{}{}", m, e);
    }
    s
}

/// awk `sprintf`.
fn format(fmt: &str, args: &[Value], convfmt: &str) -> String {
    let c: Vec<char> = fmt.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let mut ai = 0;
    let mut next_arg = || {
        let v = args.get(ai).cloned().unwrap_or(Value::Uninit);
        ai += 1;
        v
    };
    while i < c.len() {
        if c[i] != '%' {
            out.push(c[i]);
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        if i < c.len() && c[i] == '%' {
            out.push('%');
            i += 1;
            continue;
        }
        let mut sp = Spec { minus: false, plus: false, space: false, alt: false, zero: false, width: 0, prec: None };
        while i < c.len() {
            match c[i] {
                '-' => sp.minus = true,
                '+' => sp.plus = true,
                ' ' => sp.space = true,
                '#' => sp.alt = true,
                '0' => sp.zero = true,
                _ => break,
            }
            i += 1;
        }
        if i < c.len() && c[i] == '*' {
            let w = next_arg().num() as i64;
            if w < 0 {
                sp.minus = true;
            }
            sp.width = w.unsigned_abs() as usize;
            i += 1;
        } else {
            while i < c.len() && c[i].is_ascii_digit() {
                sp.width = sp.width * 10 + c[i].to_digit(10).unwrap_or(0) as usize;
                i += 1;
            }
        }
        if i < c.len() && c[i] == '.' {
            i += 1;
            if i < c.len() && c[i] == '*' {
                let p = next_arg().num() as i64;
                sp.prec = if p < 0 { None } else { Some(p as usize) };
                i += 1;
            } else {
                let mut p = 0;
                while i < c.len() && c[i].is_ascii_digit() {
                    p = p * 10 + c[i].to_digit(10).unwrap_or(0) as usize;
                    i += 1;
                }
                sp.prec = Some(p);
            }
        }
        while i < c.len() && matches!(c[i], 'h' | 'l' | 'L' | 'q' | 'j' | 'z' | 't') {
            i += 1;
        }
        if i >= c.len() {
            out.extend(&c[start..]);
            break;
        }
        let conv = c[i];
        i += 1;
        match conv {
            'd' | 'i' => {
                let v = next_arg().num();
                if !v.is_finite() {
                    let body = if v.is_nan() { "nan" } else { "inf" };
                    let sign = if v < 0.0 {
                        "-"
                    } else if sp.plus {
                        "+"
                    } else {
                        ""
                    };
                    pad(&mut out, sign, body, &sp, false);
                    continue;
                }
                let n = v.trunc() as i64;
                let mut digits = n.unsigned_abs().to_string();
                if let Some(p) = sp.prec {
                    if p == 0 && n == 0 {
                        digits.clear();
                    } else if digits.len() < p {
                        digits = format!("{}{}", "0".repeat(p - digits.len()), digits);
                    }
                }
                let sign = if n < 0 {
                    "-"
                } else if sp.plus {
                    "+"
                } else if sp.space {
                    " "
                } else {
                    ""
                };
                pad(&mut out, sign, &digits, &sp, sp.prec.is_none());
            }
            'o' | 'x' | 'X' | 'u' => {
                let v = next_arg().num();
                let u = if v < 0.0 { (v.trunc() as i64) as u64 } else { v.trunc() as u64 };
                let mut digits = match conv {
                    'o' => format!("{:o}", u),
                    'x' => format!("{:x}", u),
                    'X' => format!("{:X}", u),
                    _ => u.to_string(),
                };
                if let Some(p) = sp.prec {
                    if p == 0 && u == 0 {
                        digits.clear();
                    } else if digits.len() < p {
                        digits = format!("{}{}", "0".repeat(p - digits.len()), digits);
                    }
                }
                let mut prefix = "";
                if sp.alt {
                    match conv {
                        'o' if !digits.starts_with('0') => digits.insert(0, '0'),
                        'x' if u != 0 => prefix = "0x",
                        'X' if u != 0 => prefix = "0X",
                        _ => {}
                    }
                }
                pad(&mut out, prefix, &digits, &sp, sp.prec.is_none());
            }
            'e' | 'E' | 'f' | 'F' | 'g' | 'G' => {
                let v = next_arg().num();
                let upper = conv.is_ascii_uppercase();
                let neg = v.is_sign_negative() && !v.is_nan();
                let sign = if neg {
                    "-"
                } else if sp.plus {
                    "+"
                } else if sp.space {
                    " "
                } else {
                    ""
                };
                if !v.is_finite() {
                    let body = if v.is_nan() { "nan" } else { "inf" };
                    let body = if upper { body.to_uppercase() } else { body.to_string() };
                    pad(&mut out, sign, &body, &sp, false);
                    continue;
                }
                let a = v.abs();
                let p = sp.prec.unwrap_or(6);
                let mut body = match conv {
                    'f' | 'F' => format!("{:.*}", p, a),
                    'e' | 'E' => fmt_e(a, p, upper),
                    _ => fmt_g(a, p, sp.alt, upper),
                };
                if sp.alt && p == 0 && matches!(conv, 'f' | 'F') {
                    body.push('.');
                }
                pad(&mut out, sign, &body, &sp, true);
            }
            'c' => {
                let v = next_arg();
                let body = match &v {
                    Value::Num(n) | Value::StrNum(_, n) => {
                        char::from_u32(*n as u32).map(|c| c.to_string()).unwrap_or_default()
                    }
                    Value::Str(s) => s.chars().next().map(|c| c.to_string()).unwrap_or_default(),
                    Value::Uninit => String::new(),
                };
                pad(&mut out, "", &body, &sp, false);
            }
            's' => {
                let s = val_str(&next_arg(), convfmt);
                match sp.prec {
                    Some(p) if char_len(&s) > p => pad(&mut out, "", char_slice(&s, 0, p), &sp, false),
                    _ => pad(&mut out, "", &s, &sp, false),
                }
            }
            _ => out.extend(&c[start..i]),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Regular expressions: awk ERE -> regex-lite syntax
// ---------------------------------------------------------------------------

fn push_lit(out: &mut String, c: char) {
    if c.is_ascii_alphanumeric() || c == '_' || c == ' ' || !c.is_ascii() {
        out.push(c);
    } else {
        out.push_str(&format!("\\x{{{:X}}}", c as u32));
    }
}

/// Decode an escape `\e` (the char after the backslash) used in regexes; None = not a char escape.
fn regex_escape_char(cs: &[char], i: &mut usize) -> char {
    let e = cs[*i];
    *i += 1;
    match e {
        'n' => '\n',
        't' => '\t',
        'r' => '\r',
        'f' => '\x0c',
        'v' => '\x0b',
        'a' => '\x07',
        'b' => '\x08',
        '0'..='7' => {
            let mut v = e.to_digit(8).unwrap_or(0);
            let mut k = 0;
            while k < 2 && *i < cs.len() && cs[*i].is_digit(8) {
                v = v * 8 + cs[*i].to_digit(8).unwrap_or(0);
                *i += 1;
                k += 1;
            }
            char::from_u32(v).unwrap_or('\0')
        }
        c => c,
    }
}

fn class_ranges(name: &str) -> Option<&'static str> {
    Some(match name {
        "alpha" => "a-zA-Z",
        "digit" => "0-9",
        "alnum" => "a-zA-Z0-9",
        "upper" => "A-Z",
        "lower" => "a-z",
        "space" => "\\x{20}\\x{9}\\x{A}\\x{B}\\x{C}\\x{D}",
        "blank" => "\\x{20}\\x{9}",
        "punct" => "\\x{21}-\\x{2F}\\x{3A}-\\x{40}\\x{5B}-\\x{60}\\x{7B}-\\x{7E}",
        "print" => "\\x{20}-\\x{7E}",
        "graph" => "\\x{21}-\\x{7E}",
        "cntrl" => "\\x{0}-\\x{1F}\\x{7F}",
        "xdigit" => "0-9A-Fa-f",
        "word" => "a-zA-Z0-9_",
        _ => return None,
    })
}

/// Translate a bracket expression starting at cs[i] == '['. Returns None if unterminated.
fn translate_bracket(cs: &[char], i: &mut usize) -> Option<String> {
    let mut j = *i + 1;
    let mut out = String::from("[");
    if j < cs.len() && cs[j] == '^' {
        out.push('^');
        j += 1;
    }
    let mut first = true;
    let mut items = 0;
    loop {
        if j >= cs.len() {
            return None;
        }
        let c = cs[j];
        if c == ']' && !first {
            j += 1;
            break;
        }
        first = false;
        if c == '[' && j + 1 < cs.len() && matches!(cs[j + 1], ':' | '.' | '=') {
            let d = cs[j + 1];
            if let Some(e) = (j + 2..cs.len().saturating_sub(1)).find(|&k| cs[k] == d && cs[k + 1] == ']') {
                let name: String = cs[j + 2..e].iter().collect();
                if d == ':' {
                    out.push_str(class_ranges(&name)?);
                } else {
                    for ch in name.chars() {
                        push_lit(&mut out, ch);
                    }
                }
                items += 1;
                j = e + 2;
                continue;
            }
        }
        let lo = if c == '\\' && j + 1 < cs.len() {
            j += 1;
            regex_escape_char(cs, &mut j)
        } else {
            j += 1;
            c
        };
        push_lit(&mut out, lo);
        items += 1;
        if j + 1 < cs.len() && cs[j] == '-' && cs[j + 1] != ']' {
            j += 1;
            let hi = if cs[j] == '\\' && j + 1 < cs.len() {
                j += 1;
                regex_escape_char(cs, &mut j)
            } else {
                j += 1;
                cs[j - 1]
            };
            if hi < lo {
                return None;
            }
            out.push('-');
            push_lit(&mut out, hi);
        }
    }
    if items == 0 {
        return None;
    }
    out.push(']');
    *i = j;
    Some(out)
}

fn translate_regex(src: &str) -> String {
    let cs: Vec<char> = src.chars().collect();
    let mut out = String::from("(?s)");
    let mut i = 0;
    // `at_start`: a quantifier here would have nothing to repeat (so it is literal).
    let mut at_start = true;
    let mut after_quant = false;
    while i < cs.len() {
        let c = cs[i];
        let was_quant = after_quant;
        after_quant = false;
        match c {
            '\\' => {
                i += 1;
                if i >= cs.len() {
                    out.push_str("\\\\");
                    break;
                }
                match cs[i] {
                    'y' | '<' | '>' => {
                        out.push_str("\\b");
                        i += 1;
                    }
                    'B' | 's' | 'S' | 'w' | 'W' | 'd' | 'D' => {
                        out.push('\\');
                        out.push(cs[i]);
                        i += 1;
                    }
                    '`' => {
                        out.push_str("\\A");
                        i += 1;
                    }
                    '\'' => {
                        out.push_str("\\z");
                        i += 1;
                    }
                    _ => {
                        let ch = regex_escape_char(&cs, &mut i);
                        push_lit(&mut out, ch);
                    }
                }
                at_start = false;
            }
            '[' => {
                let mut j = i;
                match translate_bracket(&cs, &mut j) {
                    Some(b) => {
                        out.push_str(&b);
                        i = j;
                    }
                    None => {
                        push_lit(&mut out, '[');
                        i += 1;
                    }
                }
                at_start = false;
            }
            '{' => {
                // Interval expression `{n}`, `{n,}`, `{n,m}`, `{,m}`; otherwise a literal brace.
                let mut j = i + 1;
                let mut lo = String::new();
                while j < cs.len() && cs[j].is_ascii_digit() {
                    lo.push(cs[j]);
                    j += 1;
                }
                let mut hi = None;
                if j < cs.len() && cs[j] == ',' {
                    j += 1;
                    let mut h = String::new();
                    while j < cs.len() && cs[j].is_ascii_digit() {
                        h.push(cs[j]);
                        j += 1;
                    }
                    hi = Some(h);
                }
                let valid =
                    j < cs.len() && cs[j] == '}' && (!lo.is_empty() || hi.as_ref().is_some_and(|h| !h.is_empty()));
                if valid && !at_start && !was_quant {
                    let lo = if lo.is_empty() { "0".to_string() } else { lo };
                    match hi {
                        None => out.push_str(&format!("{{{}}}", lo)),
                        Some(h) => out.push_str(&format!("{{{},{}}}", lo, h)),
                    }
                    i = j + 1;
                    after_quant = true;
                } else {
                    push_lit(&mut out, '{');
                    i += 1;
                    at_start = false;
                }
            }
            '*' | '+' | '?' => {
                if at_start {
                    push_lit(&mut out, c);
                    at_start = false;
                } else if !was_quant {
                    out.push(c);
                    after_quant = true;
                } else {
                    after_quant = true; // `a**` etc.: drop the redundant quantifier
                }
                i += 1;
            }
            '(' | '|' | '^' => {
                out.push(c);
                at_start = true;
                i += 1;
            }
            ')' | '$' | '.' => {
                out.push(c);
                at_start = false;
                i += 1;
            }
            _ => {
                push_lit(&mut out, c);
                at_start = false;
                i += 1;
            }
        }
    }
    out
}

fn compile_regex(src: &str) -> Result<Regex, String> {
    Regex::new(&translate_regex(src)).map_err(|_| format!("invalid regular expression /{}/", src))
}

/// Process backslash escapes in string literals and command-line values.
fn unescape(s: &str) -> String {
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < cs.len() {
        if cs[i] != '\\' || i + 1 >= cs.len() {
            out.push(cs[i]);
            i += 1;
            continue;
        }
        i += 1;
        match cs[i] {
            '"' | '\\' | '/' => {
                out.push(cs[i]);
                i += 1;
            }
            'n' | 't' | 'r' | 'f' | 'v' | 'a' | 'b' | '0'..='7' => out.push(regex_escape_char(&cs, &mut i)),
            c => {
                out.push('\\');
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Bi {
    Length,
    Substr,
    Index,
    Split,
    Sub,
    Gsub,
    Match,
    Sprintf,
    Sin,
    Cos,
    Atan2,
    Exp,
    Log,
    Sqrt,
    Int,
    Rand,
    Srand,
    Tolower,
    Toupper,
    System,
    Close,
    Fflush,
}

impl Bi {
    fn from_name(s: &str) -> Option<Bi> {
        Some(match s {
            "length" => Bi::Length,
            "substr" => Bi::Substr,
            "index" => Bi::Index,
            "split" => Bi::Split,
            "sub" => Bi::Sub,
            "gsub" => Bi::Gsub,
            "match" => Bi::Match,
            "sprintf" => Bi::Sprintf,
            "sin" => Bi::Sin,
            "cos" => Bi::Cos,
            "atan2" => Bi::Atan2,
            "exp" => Bi::Exp,
            "log" => Bi::Log,
            "sqrt" => Bi::Sqrt,
            "int" => Bi::Int,
            "rand" => Bi::Rand,
            "srand" => Bi::Srand,
            "tolower" => Bi::Tolower,
            "toupper" => Bi::Toupper,
            "system" => Bi::System,
            "close" => Bi::Close,
            "fflush" => Bi::Fflush,
            _ => return None,
        })
    }
    fn arity(self) -> (usize, usize) {
        match self {
            Bi::Length | Bi::Srand | Bi::Fflush => (0, 1),
            Bi::Rand => (0, 0),
            Bi::Substr | Bi::Split | Bi::Sub | Bi::Gsub | Bi::Match => (2, 3),
            Bi::Index | Bi::Atan2 => (2, 2),
            Bi::Sprintf => (1, usize::MAX),
            Bi::Close => (1, 2),
            _ => (1, 1),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Name(String),
    /// Identifier immediately followed by `(` (user function call).
    Func(String),
    Builtin(Bi),
    Begin,
    End,
    Function,
    If,
    Else,
    While,
    For,
    Do,
    Break,
    Continue,
    Next,
    Nextfile,
    Exit,
    Return,
    Delete,
    Getline,
    Print,
    Printf,
    In,
    LBrace,
    RBrace,
    LParen,
    RParen,
    LBrack,
    RBrack,
    Semi,
    Nl,
    Comma,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Caret,
    Not,
    Gt,
    Lt,
    Pipe,
    Question,
    Colon,
    Tilde,
    NoMatch,
    Dollar,
    Assign,
    AddA,
    SubA,
    MulA,
    DivA,
    ModA,
    PowA,
    Eq,
    Le,
    Ge,
    Ne,
    Incr,
    Decr,
    And,
    Or,
    Append,
    Eof,
}

#[derive(Clone)]
struct Lexer {
    src: Rc<[char]>,
    pos: usize,
    line: usize,
    skip_nl: bool,
    start: usize,
}

impl Lexer {
    fn new(src: &str) -> Lexer {
        Lexer { src: src.chars().collect::<Vec<_>>().into(), pos: 0, line: 1, skip_nl: false, start: 0 }
    }
    fn peekc(&self, o: usize) -> char {
        self.src.get(self.pos + o).copied().unwrap_or('\0')
    }
    fn next(&mut self) -> Result<Tok, String> {
        loop {
            match self.peekc(0) {
                ' ' | '\t' | '\r' => self.pos += 1,
                '\\' if self.peekc(1) == '\n' => {
                    self.pos += 2;
                    self.line += 1;
                }
                '\\' if self.peekc(1) == '\r' && self.peekc(2) == '\n' => {
                    self.pos += 3;
                    self.line += 1;
                }
                '#' => {
                    while self.pos < self.src.len() && self.src[self.pos] != '\n' {
                        self.pos += 1;
                    }
                }
                '\n' if self.skip_nl => {
                    self.pos += 1;
                    self.line += 1;
                }
                _ => break,
            }
        }
        self.start = self.pos;
        let t = self.lex()?;
        self.skip_nl = matches!(t, Tok::LBrace | Tok::And | Tok::Or | Tok::Comma | Tok::Do | Tok::Else);
        Ok(t)
    }
    fn two(&mut self, c: char, yes: Tok, no: Tok) -> Tok {
        if self.peekc(0) == c {
            self.pos += 1;
            yes
        } else {
            no
        }
    }
    fn lex(&mut self) -> Result<Tok, String> {
        if self.pos >= self.src.len() {
            return Ok(Tok::Eof);
        }
        let c = self.src[self.pos];
        self.pos += 1;
        Ok(match c {
            '\n' => {
                self.line += 1;
                Tok::Nl
            }
            '{' => Tok::LBrace,
            '}' => Tok::RBrace,
            '(' => Tok::LParen,
            ')' => Tok::RParen,
            '[' => Tok::LBrack,
            ']' => Tok::RBrack,
            ';' => Tok::Semi,
            ',' => Tok::Comma,
            '?' => Tok::Question,
            ':' => Tok::Colon,
            '~' => Tok::Tilde,
            '$' => Tok::Dollar,
            '+' => match self.peekc(0) {
                '+' => {
                    self.pos += 1;
                    Tok::Incr
                }
                '=' => {
                    self.pos += 1;
                    Tok::AddA
                }
                _ => Tok::Plus,
            },
            '-' => match self.peekc(0) {
                '-' => {
                    self.pos += 1;
                    Tok::Decr
                }
                '=' => {
                    self.pos += 1;
                    Tok::SubA
                }
                _ => Tok::Minus,
            },
            '*' => match (self.peekc(0), self.peekc(1)) {
                ('*', '=') => {
                    self.pos += 2;
                    Tok::PowA
                }
                ('*', _) => {
                    self.pos += 1;
                    Tok::Caret
                }
                ('=', _) => {
                    self.pos += 1;
                    Tok::MulA
                }
                _ => Tok::Star,
            },
            '/' => self.two('=', Tok::DivA, Tok::Slash),
            '%' => self.two('=', Tok::ModA, Tok::Percent),
            '^' => self.two('=', Tok::PowA, Tok::Caret),
            '=' => self.two('=', Tok::Eq, Tok::Assign),
            '!' => match self.peekc(0) {
                '=' => {
                    self.pos += 1;
                    Tok::Ne
                }
                '~' => {
                    self.pos += 1;
                    Tok::NoMatch
                }
                _ => Tok::Not,
            },
            '<' => self.two('=', Tok::Le, Tok::Lt),
            '>' => match self.peekc(0) {
                '=' => {
                    self.pos += 1;
                    Tok::Ge
                }
                '>' => {
                    self.pos += 1;
                    Tok::Append
                }
                _ => Tok::Gt,
            },
            '|' => self.two('|', Tok::Or, Tok::Pipe),
            '&' => {
                if self.peekc(0) == '&' {
                    self.pos += 1;
                    Tok::And
                } else {
                    return Err("unexpected character '&'".into());
                }
            }
            '"' => self.lex_string()?,
            '0'..='9' => self.lex_number(),
            '.' if self.peekc(0).is_ascii_digit() => self.lex_number(),
            c if c.is_ascii_alphabetic() || c == '_' => {
                let st = self.pos - 1;
                while self.peekc(0).is_ascii_alphanumeric() || self.peekc(0) == '_' {
                    self.pos += 1;
                }
                let name: String = self.src[st..self.pos].iter().collect();
                match name.as_str() {
                    "BEGIN" => Tok::Begin,
                    "END" => Tok::End,
                    "function" | "func" => Tok::Function,
                    "if" => Tok::If,
                    "else" => Tok::Else,
                    "while" => Tok::While,
                    "for" => Tok::For,
                    "do" => Tok::Do,
                    "break" => Tok::Break,
                    "continue" => Tok::Continue,
                    "next" => Tok::Next,
                    "nextfile" => Tok::Nextfile,
                    "exit" => Tok::Exit,
                    "return" => Tok::Return,
                    "delete" => Tok::Delete,
                    "getline" => Tok::Getline,
                    "print" => Tok::Print,
                    "printf" => Tok::Printf,
                    "in" => Tok::In,
                    _ => match Bi::from_name(&name) {
                        Some(b) => Tok::Builtin(b),
                        None if self.peekc(0) == '(' => Tok::Func(name),
                        None => Tok::Name(name),
                    },
                }
            }
            c => return Err(format!("unexpected character '{}'", c)),
        })
    }
    fn lex_number(&mut self) -> Tok {
        let st = self.pos - 1;
        if self.src[st] == '0' && matches!(self.peekc(0), 'x' | 'X') && self.peekc(1).is_ascii_hexdigit() {
            self.pos += 1;
            let hs = self.pos;
            while self.peekc(0).is_ascii_hexdigit() {
                self.pos += 1;
            }
            let h: String = self.src[hs..self.pos].iter().collect();
            return Tok::Num(u64::from_str_radix(&h, 16).unwrap_or(0) as f64);
        }
        while self.peekc(0).is_ascii_digit() {
            self.pos += 1;
        }
        if self.src[st] != '.' && self.peekc(0) == '.' {
            self.pos += 1;
            while self.peekc(0).is_ascii_digit() {
                self.pos += 1;
            }
        }
        if matches!(self.peekc(0), 'e' | 'E') {
            let d = if matches!(self.peekc(1), '+' | '-') { 2 } else { 1 };
            if self.peekc(d).is_ascii_digit() {
                self.pos += d;
                while self.peekc(0).is_ascii_digit() {
                    self.pos += 1;
                }
            }
        }
        let s: String = self.src[st..self.pos].iter().collect();
        Tok::Num(s.parse().unwrap_or(0.0))
    }
    fn lex_string(&mut self) -> Result<Tok, String> {
        let mut raw = String::new();
        loop {
            if self.pos >= self.src.len() {
                return Err("non-terminated string".into());
            }
            let c = self.src[self.pos];
            self.pos += 1;
            match c {
                '"' => break,
                '\n' => return Err("newline in string".into()),
                '\\' if self.peekc(0) == '\n' => {
                    self.pos += 1;
                    self.line += 1;
                }
                '\\' if self.pos < self.src.len() => {
                    raw.push('\\');
                    raw.push(self.src[self.pos]);
                    self.pos += 1;
                }
                c => raw.push(c),
            }
        }
        Ok(Tok::Str(unescape(&raw)))
    }
    /// Re-lex from `start` (a `/` token) as a regex literal.
    fn lex_regex(&mut self, start: usize) -> Result<String, String> {
        self.pos = start + 1;
        let mut s = String::new();
        let mut in_br = false;
        loop {
            if self.pos >= self.src.len() || self.src[self.pos] == '\n' {
                return Err("non-terminated regular expression".into());
            }
            let c = self.src[self.pos];
            self.pos += 1;
            if c == '\\' && self.pos < self.src.len() && self.src[self.pos] != '\n' {
                let e = self.src[self.pos];
                self.pos += 1;
                if e != '/' {
                    s.push('\\');
                }
                s.push(e);
                continue;
            }
            if in_br {
                if c == '[' && self.peekc(0) == ':' {
                    s.push(c);
                    while self.pos < self.src.len() && self.src[self.pos] != '\n' {
                        let d = self.src[self.pos];
                        s.push(d);
                        self.pos += 1;
                        if d == ']' && s.ends_with(":]") && s.len() > 3 {
                            break;
                        }
                    }
                    continue;
                }
                if c == ']' {
                    in_br = false;
                }
                s.push(c);
                continue;
            }
            match c {
                '/' => break,
                '[' => {
                    s.push('[');
                    in_br = true;
                    if self.peekc(0) == '^' {
                        s.push('^');
                        self.pos += 1;
                    }
                    if self.peekc(0) == ']' {
                        s.push(']');
                        self.pos += 1;
                    }
                }
                c => s.push(c),
            }
        }
        self.skip_nl = false;
        Ok(s)
    }
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum VarRef {
    Global(usize),
    Local(usize),
}

#[derive(Clone, Copy, Debug)]
enum BinOp {
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Pow,
}

#[derive(Clone, Copy, Debug)]
enum CmpOp {
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
}

#[derive(Debug)]
enum GetSrc {
    Main,
    File(Box<Expr>),
    Cmd(Box<Expr>),
}

#[derive(Debug)]
enum Expr {
    Num(f64),
    Str(Rc<str>),
    Regex(usize),
    Var(VarRef),
    Index(VarRef, Vec<Expr>),
    Field(Box<Expr>),
    Assign(Option<BinOp>, Box<Expr>, Box<Expr>),
    Cond(Box<Expr>, Box<Expr>, Box<Expr>),
    And(Box<Expr>, Box<Expr>),
    Or(Box<Expr>, Box<Expr>),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    Pos(Box<Expr>),
    Bin(BinOp, Box<Expr>, Box<Expr>),
    Cmp(CmpOp, Box<Expr>, Box<Expr>),
    Match(bool, Box<Expr>, Box<Expr>),
    Concat(Box<Expr>, Box<Expr>),
    In(Vec<Expr>, VarRef),
    Incr(bool, f64, Box<Expr>),
    Call(usize, Vec<Expr>),
    Builtin(Bi, Vec<Expr>),
    Getline(GetSrc, Option<Box<Expr>>),
    /// `(a, b)` — only valid as a print argument list or before `in`.
    Group(Vec<Expr>),
}

impl Expr {
    fn is_lvalue(&self) -> bool {
        matches!(self, Expr::Var(_) | Expr::Index(..) | Expr::Field(_))
    }
}

#[derive(Debug)]
enum Redir {
    File(Expr),
    Append(Expr),
    Pipe(Expr),
}

#[derive(Debug)]
enum Stmt {
    Expr(Expr),
    Print(Vec<Expr>, Option<Redir>),
    Printf(Vec<Expr>, Option<Redir>),
    If(Expr, Box<Stmt>, Option<Box<Stmt>>),
    While(Expr, Box<Stmt>),
    Do(Box<Stmt>, Expr),
    For(Option<Expr>, Option<Expr>, Option<Expr>, Box<Stmt>),
    ForIn(VarRef, VarRef, Box<Stmt>),
    Block(Vec<Stmt>),
    Next,
    NextFile,
    Exit(Option<Expr>),
    Return(Option<Expr>),
    Break,
    Continue,
    Delete(VarRef, Option<Vec<Expr>>),
}

enum Pattern {
    All,
    Expr(Expr),
    Range(Expr, Expr),
}

struct Rule {
    pattern: Pattern,
    action: Option<Vec<Stmt>>,
}

struct Func {
    nparams: usize,
    body: Vec<Stmt>,
    array_params: Vec<bool>,
    /// (callee, arg position, local index) for locals passed straight to another function.
    edges: Vec<(usize, usize, usize)>,
}

struct Program {
    begin: Vec<Vec<Stmt>>,
    end: Vec<Vec<Stmt>>,
    rules: Vec<Rule>,
    funcs: Vec<Func>,
    globals: HashMap<String, usize>,
    nglobals: usize,
    regexes: Vec<Rc<Regex>>,
}

const NR: usize = 0;
const NF: usize = 1;
const FNR: usize = 2;
const FS: usize = 3;
const OFS: usize = 4;
const ORS: usize = 5;
const RS: usize = 6;
const FILENAME: usize = 7;
const SUBSEP: usize = 8;
const RSTART: usize = 9;
const RLENGTH: usize = 10;
const CONVFMT: usize = 11;
const OFMT: usize = 12;
const ENVIRON: usize = 13;
const ARGC: usize = 14;
const ARGV: usize = 15;
const SPECIALS: [&str; 16] = [
    "NR", "NF", "FNR", "FS", "OFS", "ORS", "RS", "FILENAME", "SUBSEP", "RSTART", "RLENGTH", "CONVFMT", "OFMT",
    "ENVIRON", "ARGC", "ARGV",
];

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

type PResult<T> = Result<T, String>;

struct Parser {
    lx: Lexer,
    tok: Tok,
    tok_start: usize,
    tok_line: usize,
    globals: HashMap<String, usize>,
    nglobals: usize,
    func_idx: HashMap<String, usize>,
    func_names: Vec<String>,
    funcs: Vec<Option<Func>>,
    locals: Option<HashMap<String, usize>>,
    cur_arr: Vec<bool>,
    cur_edges: Vec<(usize, usize, usize)>,
    regexes: Vec<Rc<Regex>>,
    regex_idx: HashMap<String, usize>,
}

fn parse_program(src: &str) -> PResult<Program> {
    let mut p = Parser {
        lx: Lexer::new(src),
        tok: Tok::Eof,
        tok_start: 0,
        tok_line: 1,
        globals: HashMap::new(),
        nglobals: 0,
        func_idx: HashMap::new(),
        func_names: Vec::new(),
        funcs: Vec::new(),
        locals: None,
        cur_arr: Vec::new(),
        cur_edges: Vec::new(),
        regexes: Vec::new(),
        regex_idx: HashMap::new(),
    };
    for s in SPECIALS {
        p.global(s);
    }
    p.advance()?;
    let mut prog = Program {
        begin: Vec::new(),
        end: Vec::new(),
        rules: Vec::new(),
        funcs: Vec::new(),
        globals: HashMap::new(),
        nglobals: 0,
        regexes: Vec::new(),
    };
    loop {
        p.skip_terms()?;
        if p.tok == Tok::Eof {
            break;
        }
        p.item(&mut prog)?;
    }
    let mut funcs = Vec::new();
    for (i, f) in p.funcs.into_iter().enumerate() {
        match f {
            Some(f) => funcs.push(f),
            None => return Err(format!("calling undefined function {}", p.func_names[i])),
        }
    }
    // Propagate "parameter is used as an array" through direct pass-throughs.
    loop {
        let mut changed = false;
        for fi in 0..funcs.len() {
            for k in 0..funcs[fi].edges.len() {
                let (callee, pos, li) = funcs[fi].edges[k];
                if funcs[callee].array_params.get(pos).copied().unwrap_or(false) && !funcs[fi].array_params[li] {
                    funcs[fi].array_params[li] = true;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    prog.funcs = funcs;
    prog.globals = p.globals;
    prog.nglobals = p.nglobals;
    prog.regexes = p.regexes;
    Ok(prog)
}

impl Parser {
    fn err(&self, msg: &str) -> String {
        format!("syntax error at source line {}: {}", self.tok_line, msg)
    }
    fn unexpected(&self) -> String {
        let t = match &self.tok {
            Tok::Eof => "end of program".to_string(),
            Tok::Nl => "newline".to_string(),
            _ => {
                let end = self.lx.pos.min(self.lx.src.len());
                format!("'{}'", self.lx.src[self.tok_start.min(end)..end].iter().collect::<String>())
            }
        };
        self.err(&format!("unexpected {}", t))
    }
    fn advance(&mut self) -> PResult<()> {
        let t = self.lx.next().map_err(|e| self.err(&e))?;
        self.tok_start = self.lx.start;
        self.tok_line = self.lx.line;
        self.tok = t;
        Ok(())
    }
    fn expect(&mut self, t: Tok) -> PResult<()> {
        if self.tok != t {
            return Err(self.unexpected());
        }
        self.advance()
    }
    fn save(&self) -> (Lexer, Tok, usize, usize) {
        (self.lx.clone(), self.tok.clone(), self.tok_start, self.tok_line)
    }
    fn restore(&mut self, s: (Lexer, Tok, usize, usize)) {
        self.lx = s.0;
        self.tok = s.1;
        self.tok_start = s.2;
        self.tok_line = s.3;
    }
    fn peek_next(&self) -> Tok {
        let mut lx = self.lx.clone();
        lx.next().unwrap_or(Tok::Eof)
    }
    fn skip_nl(&mut self) -> PResult<()> {
        while self.tok == Tok::Nl {
            self.advance()?;
        }
        Ok(())
    }
    fn skip_terms(&mut self) -> PResult<()> {
        while self.tok == Tok::Nl || self.tok == Tok::Semi {
            self.advance()?;
        }
        Ok(())
    }
    fn global(&mut self, name: &str) -> usize {
        if let Some(&i) = self.globals.get(name) {
            return i;
        }
        let i = self.nglobals;
        self.nglobals += 1;
        self.globals.insert(name.to_string(), i);
        i
    }
    fn var_ref(&mut self, name: &str) -> VarRef {
        if let Some(l) = &self.locals {
            if let Some(&i) = l.get(name) {
                return VarRef::Local(i);
            }
        }
        VarRef::Global(self.global(name))
    }
    fn mark_array(&mut self, r: VarRef) {
        if let VarRef::Local(i) = r {
            if let Some(b) = self.cur_arr.get_mut(i) {
                *b = true;
            }
        }
    }
    fn func(&mut self, name: &str) -> usize {
        if let Some(&i) = self.func_idx.get(name) {
            return i;
        }
        let i = self.funcs.len();
        self.funcs.push(None);
        self.func_names.push(name.to_string());
        self.func_idx.insert(name.to_string(), i);
        i
    }
    fn regex(&mut self, src: &str) -> PResult<usize> {
        if let Some(&i) = self.regex_idx.get(src) {
            return Ok(i);
        }
        let re = compile_regex(src).map_err(|e| self.err(&e))?;
        let i = self.regexes.len();
        self.regexes.push(Rc::new(re));
        self.regex_idx.insert(src.to_string(), i);
        Ok(i)
    }
    fn name(&mut self) -> PResult<String> {
        match &self.tok {
            Tok::Name(n) => {
                let n = n.clone();
                self.advance()?;
                Ok(n)
            }
            _ => Err(self.unexpected()),
        }
    }

    fn item(&mut self, prog: &mut Program) -> PResult<()> {
        match self.tok {
            Tok::Function => {
                self.advance()?;
                let name = match &self.tok {
                    Tok::Name(n) | Tok::Func(n) => n.clone(),
                    _ => return Err(self.unexpected()),
                };
                self.advance()?;
                self.expect(Tok::LParen)?;
                let mut params: Vec<String> = Vec::new();
                while self.tok != Tok::RParen {
                    let p = self.name()?;
                    if params.contains(&p) {
                        return Err(self.err(&format!("duplicate parameter {}", p)));
                    }
                    params.push(p);
                    if self.tok == Tok::Comma {
                        self.advance()?;
                    } else {
                        break;
                    }
                }
                self.expect(Tok::RParen)?;
                self.skip_nl()?;
                let fi = self.func(&name);
                if self.funcs[fi].is_some() {
                    return Err(self.err(&format!("function {} redefined", name)));
                }
                self.locals = Some(params.iter().enumerate().map(|(i, p)| (p.clone(), i)).collect());
                self.cur_arr = vec![false; params.len()];
                self.cur_edges.clear();
                let body = self.block()?;
                self.locals = None;
                self.funcs[fi] = Some(Func {
                    nparams: params.len(),
                    body,
                    array_params: std::mem::take(&mut self.cur_arr),
                    edges: std::mem::take(&mut self.cur_edges),
                });
            }
            Tok::Begin => {
                self.advance()?;
                self.skip_nl()?;
                let b = self.block()?;
                prog.begin.push(b);
            }
            Tok::End => {
                self.advance()?;
                self.skip_nl()?;
                let b = self.block()?;
                prog.end.push(b);
            }
            Tok::LBrace => {
                let b = self.block()?;
                prog.rules.push(Rule { pattern: Pattern::All, action: Some(b) });
            }
            _ => {
                let a = self.expr(false)?;
                let pattern = if self.tok == Tok::Comma {
                    self.advance()?;
                    let b = self.expr(false)?;
                    Pattern::Range(a, b)
                } else {
                    Pattern::Expr(a)
                };
                let action = if self.tok == Tok::LBrace {
                    Some(self.block()?)
                } else {
                    if !matches!(self.tok, Tok::Nl | Tok::Semi | Tok::Eof) {
                        return Err(self.unexpected());
                    }
                    None
                };
                prog.rules.push(Rule { pattern, action });
            }
        }
        Ok(())
    }

    fn block(&mut self) -> PResult<Vec<Stmt>> {
        self.expect(Tok::LBrace)?;
        let mut v = Vec::new();
        loop {
            self.skip_terms()?;
            if self.tok == Tok::RBrace {
                self.advance()?;
                return Ok(v);
            }
            if self.tok == Tok::Eof {
                return Err(self.unexpected());
            }
            v.push(self.stmt()?);
        }
    }

    fn end_simple(&mut self) -> PResult<()> {
        match self.tok {
            Tok::Semi | Tok::Nl => self.advance(),
            Tok::RBrace | Tok::Eof => Ok(()),
            _ => Err(self.unexpected()),
        }
    }

    fn is_term(&self) -> bool {
        matches!(self.tok, Tok::Semi | Tok::Nl | Tok::RBrace | Tok::Eof)
    }

    fn stmt(&mut self) -> PResult<Stmt> {
        match self.tok {
            Tok::LBrace => Ok(Stmt::Block(self.block()?)),
            Tok::Semi => {
                self.advance()?;
                Ok(Stmt::Block(Vec::new()))
            }
            Tok::If => {
                self.advance()?;
                self.expect(Tok::LParen)?;
                let c = self.expr(false)?;
                self.expect(Tok::RParen)?;
                self.skip_nl()?;
                let then = self.stmt()?;
                let saved = self.save();
                self.skip_terms()?;
                if self.tok == Tok::Else {
                    self.advance()?;
                    self.skip_nl()?;
                    let els = self.stmt()?;
                    Ok(Stmt::If(c, Box::new(then), Some(Box::new(els))))
                } else {
                    self.restore(saved);
                    Ok(Stmt::If(c, Box::new(then), None))
                }
            }
            Tok::While => {
                self.advance()?;
                self.expect(Tok::LParen)?;
                let c = self.expr(false)?;
                self.expect(Tok::RParen)?;
                if self.tok == Tok::Semi {
                    self.advance()?;
                    return Ok(Stmt::While(c, Box::new(Stmt::Block(Vec::new()))));
                }
                self.skip_nl()?;
                let body = self.stmt()?;
                Ok(Stmt::While(c, Box::new(body)))
            }
            Tok::Do => {
                self.advance()?;
                self.skip_nl()?;
                let body = self.stmt()?;
                self.skip_terms()?;
                self.expect(Tok::While)?;
                self.expect(Tok::LParen)?;
                let c = self.expr(false)?;
                self.expect(Tok::RParen)?;
                self.end_simple()?;
                Ok(Stmt::Do(Box::new(body), c))
            }
            Tok::For => {
                self.advance()?;
                self.expect(Tok::LParen)?;
                if let Tok::Name(v) = &self.tok {
                    let v = v.clone();
                    let saved = self.save();
                    self.advance()?;
                    if self.tok == Tok::In {
                        self.advance()?;
                        if let Tok::Name(a) = &self.tok {
                            let a = a.clone();
                            self.advance()?;
                            if self.tok == Tok::RParen {
                                self.advance()?;
                                self.skip_nl()?;
                                let vr = self.var_ref(&v);
                                let ar = self.var_ref(&a);
                                self.mark_array(ar);
                                let body = self.stmt()?;
                                return Ok(Stmt::ForIn(vr, ar, Box::new(body)));
                            }
                        }
                    }
                    self.restore(saved);
                }
                let init = if self.tok == Tok::Semi { None } else { Some(self.expr(false)?) };
                self.expect(Tok::Semi)?;
                self.skip_nl()?;
                let cond = if self.tok == Tok::Semi { None } else { Some(self.expr(false)?) };
                self.expect(Tok::Semi)?;
                self.skip_nl()?;
                let step = if self.tok == Tok::RParen { None } else { Some(self.expr(false)?) };
                self.expect(Tok::RParen)?;
                if self.tok == Tok::Semi {
                    self.advance()?;
                    return Ok(Stmt::For(init, cond, step, Box::new(Stmt::Block(Vec::new()))));
                }
                self.skip_nl()?;
                let body = self.stmt()?;
                Ok(Stmt::For(init, cond, step, Box::new(body)))
            }
            _ => {
                let s = self.simple_stmt()?;
                self.end_simple()?;
                Ok(s)
            }
        }
    }

    fn simple_stmt(&mut self) -> PResult<Stmt> {
        Ok(match self.tok {
            Tok::Print | Tok::Printf => {
                let is_printf = self.tok == Tok::Printf;
                self.advance()?;
                let mut args = Vec::new();
                if !self.is_term() && !matches!(self.tok, Tok::Gt | Tok::Append | Tok::Pipe) {
                    args.push(self.expr(true)?);
                    while self.tok == Tok::Comma {
                        self.advance()?;
                        args.push(self.expr(true)?);
                    }
                }
                if args.len() == 1 && matches!(args[0], Expr::Group(_)) {
                    if let Some(Expr::Group(g)) = args.pop() {
                        args = g;
                    }
                }
                let redir = match self.tok {
                    Tok::Gt => {
                        self.advance()?;
                        Some(Redir::File(self.concat()?))
                    }
                    Tok::Append => {
                        self.advance()?;
                        Some(Redir::Append(self.concat()?))
                    }
                    Tok::Pipe => {
                        self.advance()?;
                        Some(Redir::Pipe(self.concat()?))
                    }
                    _ => None,
                };
                if is_printf {
                    if args.is_empty() {
                        return Err(self.err("printf: no format"));
                    }
                    Stmt::Printf(args, redir)
                } else {
                    Stmt::Print(args, redir)
                }
            }
            Tok::Next => {
                self.advance()?;
                Stmt::Next
            }
            Tok::Nextfile => {
                self.advance()?;
                Stmt::NextFile
            }
            Tok::Break => {
                self.advance()?;
                Stmt::Break
            }
            Tok::Continue => {
                self.advance()?;
                Stmt::Continue
            }
            Tok::Exit => {
                self.advance()?;
                Stmt::Exit(if self.is_term() { None } else { Some(self.expr(false)?) })
            }
            Tok::Return => {
                if self.locals.is_none() {
                    return Err(self.err("return outside function"));
                }
                self.advance()?;
                Stmt::Return(if self.is_term() { None } else { Some(self.expr(false)?) })
            }
            Tok::Delete => {
                self.advance()?;
                let n = self.name()?;
                let r = self.var_ref(&n);
                self.mark_array(r);
                if self.tok == Tok::LBrack {
                    self.advance()?;
                    let subs = self.expr_list()?;
                    self.expect(Tok::RBrack)?;
                    Stmt::Delete(r, Some(subs))
                } else {
                    Stmt::Delete(r, None)
                }
            }
            _ => Stmt::Expr(self.expr(false)?),
        })
    }

    fn expr_list(&mut self) -> PResult<Vec<Expr>> {
        let mut v = vec![self.expr(false)?];
        while self.tok == Tok::Comma {
            self.advance()?;
            v.push(self.expr(false)?);
        }
        Ok(v)
    }

    fn expr(&mut self, ng: bool) -> PResult<Expr> {
        let lhs = self.ternary(ng)?;
        self.maybe_assign(lhs, ng)
    }

    /// If an assignment operator follows `lhs`, parse the (right-associative) assignment.
    fn maybe_assign(&mut self, lhs: Expr, ng: bool) -> PResult<Expr> {
        let op = match self.tok {
            Tok::Assign => None,
            Tok::AddA => Some(BinOp::Add),
            Tok::SubA => Some(BinOp::Sub),
            Tok::MulA => Some(BinOp::Mul),
            Tok::DivA => Some(BinOp::Div),
            Tok::ModA => Some(BinOp::Mod),
            Tok::PowA => Some(BinOp::Pow),
            _ => return Ok(lhs),
        };
        if !lhs.is_lvalue() {
            return Err(self.err("assignment to non-lvalue"));
        }
        self.advance()?;
        let rhs = self.expr(ng)?;
        Ok(Expr::Assign(op, Box::new(lhs), Box::new(rhs)))
    }

    fn ternary(&mut self, ng: bool) -> PResult<Expr> {
        let c = self.or(ng)?;
        if self.tok != Tok::Question {
            return Ok(c);
        }
        self.advance()?;
        self.skip_nl()?;
        let a = self.expr(ng)?;
        self.skip_nl()?;
        self.expect(Tok::Colon)?;
        self.skip_nl()?;
        let b = self.expr(ng)?;
        Ok(Expr::Cond(Box::new(c), Box::new(a), Box::new(b)))
    }

    fn or(&mut self, ng: bool) -> PResult<Expr> {
        let mut l = self.and(ng)?;
        while self.tok == Tok::Or {
            self.advance()?;
            let r = self.and(ng)?;
            let r = self.maybe_assign(r, ng)?;
            l = Expr::Or(Box::new(l), Box::new(r));
        }
        Ok(l)
    }

    fn and(&mut self, ng: bool) -> PResult<Expr> {
        let mut l = self.in_expr(ng)?;
        while self.tok == Tok::And {
            self.advance()?;
            let r = self.in_expr(ng)?;
            let r = self.maybe_assign(r, ng)?;
            l = Expr::And(Box::new(l), Box::new(r));
        }
        Ok(l)
    }

    fn in_expr(&mut self, ng: bool) -> PResult<Expr> {
        let mut l = self.match_expr(ng)?;
        while self.tok == Tok::In {
            self.advance()?;
            let n = self.name()?;
            let r = self.var_ref(&n);
            self.mark_array(r);
            l = Expr::In(vec![l], r);
        }
        Ok(l)
    }

    fn match_expr(&mut self, ng: bool) -> PResult<Expr> {
        let mut l = self.rel(ng)?;
        while matches!(self.tok, Tok::Tilde | Tok::NoMatch) {
            let neg = self.tok == Tok::NoMatch;
            self.advance()?;
            let r = self.rel(ng)?;
            l = Expr::Match(neg, Box::new(l), Box::new(r));
        }
        Ok(l)
    }

    fn rel(&mut self, ng: bool) -> PResult<Expr> {
        let mut l = self.pipe()?;
        loop {
            let op = match self.tok {
                Tok::Lt => CmpOp::Lt,
                Tok::Le => CmpOp::Le,
                Tok::Gt if !ng => CmpOp::Gt,
                Tok::Ge => CmpOp::Ge,
                Tok::Eq => CmpOp::Eq,
                Tok::Ne => CmpOp::Ne,
                _ => return Ok(l),
            };
            self.advance()?;
            let r = self.pipe()?;
            l = Expr::Cmp(op, Box::new(l), Box::new(r));
        }
    }

    fn pipe(&mut self) -> PResult<Expr> {
        let mut l = self.concat()?;
        while self.tok == Tok::Pipe && self.peek_next() == Tok::Getline {
            self.advance()?;
            self.advance()?;
            let var = self.opt_lvalue()?;
            l = Expr::Getline(GetSrc::Cmd(Box::new(l)), var);
        }
        Ok(l)
    }

    fn starts_concat(&self) -> bool {
        matches!(
            self.tok,
            Tok::Num(_)
                | Tok::Str(_)
                | Tok::Name(_)
                | Tok::Func(_)
                | Tok::Builtin(_)
                | Tok::Dollar
                | Tok::Not
                | Tok::LParen
                | Tok::Incr
                | Tok::Decr
        ) && !(self.tok == Tok::Not && matches!(self.peek_next(), Tok::Assign))
    }

    fn concat(&mut self) -> PResult<Expr> {
        let mut l = self.additive()?;
        while self.starts_concat() {
            let r = self.additive()?;
            l = Expr::Concat(Box::new(l), Box::new(r));
        }
        Ok(l)
    }

    fn additive(&mut self) -> PResult<Expr> {
        let mut l = self.mul()?;
        loop {
            let op = match self.tok {
                Tok::Plus => BinOp::Add,
                Tok::Minus => BinOp::Sub,
                _ => return Ok(l),
            };
            self.advance()?;
            let r = self.mul()?;
            l = Expr::Bin(op, Box::new(l), Box::new(r));
        }
    }

    fn mul(&mut self) -> PResult<Expr> {
        let mut l = self.unary()?;
        loop {
            let op = match self.tok {
                Tok::Star => BinOp::Mul,
                Tok::Slash => BinOp::Div,
                Tok::Percent => BinOp::Mod,
                _ => return Ok(l),
            };
            self.advance()?;
            let r = self.unary()?;
            l = Expr::Bin(op, Box::new(l), Box::new(r));
        }
    }

    fn unary(&mut self) -> PResult<Expr> {
        match self.tok {
            Tok::Not => {
                self.advance()?;
                Ok(Expr::Not(Box::new(self.unary()?)))
            }
            Tok::Minus => {
                self.advance()?;
                Ok(Expr::Neg(Box::new(self.unary()?)))
            }
            Tok::Plus => {
                self.advance()?;
                Ok(Expr::Pos(Box::new(self.unary()?)))
            }
            _ => self.pow(),
        }
    }

    fn pow(&mut self) -> PResult<Expr> {
        let b = self.postfix()?;
        if self.tok != Tok::Caret {
            return Ok(b);
        }
        self.advance()?;
        let e = if matches!(self.tok, Tok::Minus | Tok::Plus | Tok::Not) { self.unary()? } else { self.pow()? };
        Ok(Expr::Bin(BinOp::Pow, Box::new(b), Box::new(e)))
    }

    fn postfix(&mut self) -> PResult<Expr> {
        let e = self.primary()?;
        if e.is_lvalue() && matches!(self.tok, Tok::Incr | Tok::Decr) {
            let d = if self.tok == Tok::Incr { 1.0 } else { -1.0 };
            self.advance()?;
            return Ok(Expr::Incr(false, d, Box::new(e)));
        }
        Ok(e)
    }

    /// Optional lvalue after `getline`.
    fn opt_lvalue(&mut self) -> PResult<Option<Box<Expr>>> {
        match self.tok {
            Tok::Dollar => {
                self.advance()?;
                let e = self.field_operand()?;
                Ok(Some(Box::new(Expr::Field(Box::new(e)))))
            }
            Tok::Name(_) => Ok(Some(Box::new(self.name_ref()?))),
            _ => Ok(None),
        }
    }

    fn name_ref(&mut self) -> PResult<Expr> {
        let n = self.name()?;
        let r = self.var_ref(&n);
        if self.tok == Tok::LBrack {
            self.advance()?;
            let subs = self.expr_list()?;
            self.expect(Tok::RBrack)?;
            self.mark_array(r);
            Ok(Expr::Index(r, subs))
        } else {
            Ok(Expr::Var(r))
        }
    }

    fn field_operand(&mut self) -> PResult<Expr> {
        match self.tok {
            Tok::Minus => {
                self.advance()?;
                Ok(Expr::Neg(Box::new(self.field_operand()?)))
            }
            Tok::Plus => {
                self.advance()?;
                self.field_operand()
            }
            _ => self.primary(),
        }
    }

    fn primary(&mut self) -> PResult<Expr> {
        match self.tok.clone() {
            Tok::Num(n) => {
                self.advance()?;
                Ok(Expr::Num(n))
            }
            Tok::Str(s) => {
                self.advance()?;
                Ok(Expr::Str(s.into()))
            }
            Tok::Slash | Tok::DivA => {
                let src = self.lx.lex_regex(self.tok_start).map_err(|e| self.err(&e))?;
                let i = self.regex(&src)?;
                self.advance()?;
                Ok(Expr::Regex(i))
            }
            Tok::Dollar => {
                self.advance()?;
                let e = self.field_operand()?;
                Ok(Expr::Field(Box::new(e)))
            }
            Tok::LParen => {
                self.advance()?;
                let first = self.expr(false)?;
                if self.tok != Tok::Comma {
                    self.expect(Tok::RParen)?;
                    return Ok(first);
                }
                let mut list = vec![first];
                while self.tok == Tok::Comma {
                    self.advance()?;
                    list.push(self.expr(false)?);
                }
                self.expect(Tok::RParen)?;
                if self.tok == Tok::In {
                    self.advance()?;
                    let n = self.name()?;
                    let r = self.var_ref(&n);
                    self.mark_array(r);
                    return Ok(Expr::In(list, r));
                }
                Ok(Expr::Group(list))
            }
            Tok::Not | Tok::Minus | Tok::Plus => self.unary(),
            Tok::Incr | Tok::Decr => {
                let d = if self.tok == Tok::Incr { 1.0 } else { -1.0 };
                self.advance()?;
                let lv = self.primary()?;
                if !lv.is_lvalue() {
                    return Err(self.err("++ or -- applied to non-lvalue"));
                }
                Ok(Expr::Incr(true, d, Box::new(lv)))
            }
            Tok::Name(_) => self.name_ref(),
            Tok::Func(n) => {
                self.advance()?;
                self.expect(Tok::LParen)?;
                let args = if self.tok == Tok::RParen { Vec::new() } else { self.expr_list()? };
                self.expect(Tok::RParen)?;
                let fi = self.func(&n);
                if self.locals.is_some() {
                    for (pos, a) in args.iter().enumerate() {
                        if let Expr::Var(VarRef::Local(li)) = a {
                            self.cur_edges.push((fi, pos, *li));
                        }
                    }
                }
                Ok(Expr::Call(fi, args))
            }
            Tok::Builtin(b) => {
                self.advance()?;
                let args = if self.tok == Tok::LParen {
                    self.advance()?;
                    let a = if self.tok == Tok::RParen { Vec::new() } else { self.expr_list()? };
                    self.expect(Tok::RParen)?;
                    a
                } else if b == Bi::Length {
                    Vec::new()
                } else {
                    return Err(self.unexpected());
                };
                let (lo, hi) = b.arity();
                if args.len() < lo || args.len() > hi {
                    return Err(self.err(&format!("wrong number of arguments to {:?}", b).to_lowercase()));
                }
                if b == Bi::Split || b == Bi::Match {
                    if let Some(Expr::Var(r)) = args.get(if b == Bi::Split { 1 } else { 2 }) {
                        let r = *r;
                        self.mark_array(r);
                    }
                }
                Ok(Expr::Builtin(b, args))
            }
            Tok::Getline => {
                self.advance()?;
                let var = self.opt_lvalue()?;
                if self.tok == Tok::Lt {
                    self.advance()?;
                    let f = self.postfix()?;
                    return Ok(Expr::Getline(GetSrc::File(Box::new(f)), var));
                }
                Ok(Expr::Getline(GetSrc::Main, var))
            }
            _ => Err(self.unexpected()),
        }
    }
}

// ---------------------------------------------------------------------------
// I/O abstraction
// ---------------------------------------------------------------------------

/// Everything the interpreter needs from the outside world.
trait AwkIo {
    fn stdout(&mut self, b: &[u8]);
    fn stderr(&mut self, b: &[u8]);
    fn flush(&mut self);
    /// Seconds since the epoch (for `srand()`).
    fn now(&self) -> f64;
    /// Next chunk of stdin; empty = EOF.
    fn read_stdin(&mut self) -> LocalBoxFuture<'_, Vec<u8>>;
    fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String>;
    fn open_out(&mut self, path: &str, append: bool) -> Result<u32, String>;
    fn open_out_pipe(&mut self, cmd: &str) -> Result<u32, String>;
    fn write_out(&mut self, h: u32, b: &[u8]);
    fn close_out(&mut self, h: u32) -> LocalBoxFuture<'_, i32>;
    fn open_in_cmd(&mut self, cmd: &str) -> Result<u32, String>;
    fn read_in_cmd(&mut self, h: u32) -> LocalBoxFuture<'_, Vec<u8>>;
    fn close_in_cmd(&mut self, h: u32) -> LocalBoxFuture<'_, i32>;
    fn system(&mut self, cmd: &str) -> LocalBoxFuture<'_, i32>;
}

// ---------------------------------------------------------------------------
// Runtime data
// ---------------------------------------------------------------------------

/// Associative array preserving insertion order.
#[derive(Default)]
struct Array {
    map: HashMap<Rc<str>, usize>,
    items: Vec<Option<(Rc<str>, Value)>>,
}

impl Array {
    fn len(&self) -> usize {
        self.map.len()
    }
    fn contains(&self, k: &str) -> bool {
        self.map.contains_key(k)
    }
    fn get_or_create(&mut self, k: Rc<str>) -> Value {
        if let Some(&i) = self.map.get(&k) {
            return self.items[i].as_ref().map(|e| e.1.clone()).unwrap_or(Value::Uninit);
        }
        self.set(k, Value::Uninit);
        Value::Uninit
    }
    fn set(&mut self, k: Rc<str>, v: Value) {
        if let Some(&i) = self.map.get(&k) {
            self.items[i] = Some((k, v));
            return;
        }
        self.map.insert(k.clone(), self.items.len());
        self.items.push(Some((k, v)));
    }
    fn remove(&mut self, k: &str) {
        if let Some(i) = self.map.remove(k) {
            self.items[i] = None;
            if self.items.len() > 32 && self.map.len() < self.items.len() / 2 {
                self.items.retain(|e| e.is_some());
                for (i, e) in self.items.iter().enumerate() {
                    if let Some((k, _)) = e {
                        self.map.insert(k.clone(), i);
                    }
                }
            }
        }
    }
    fn clear(&mut self) {
        self.map.clear();
        self.items.clear();
    }
    fn keys(&self) -> Vec<Rc<str>> {
        self.items.iter().flatten().map(|(k, _)| k.clone()).collect()
    }
}

enum Cell {
    Val(Value),
    Arr(Rc<RefCell<Array>>),
}

enum Ctl {
    Next,
    NextFile,
    Exit,
    Break,
    Continue,
    Return(Value),
    Err(String),
}

type R<T> = Result<T, Ctl>;

fn rerr<T>(msg: impl Into<String>) -> R<T> {
    Err(Ctl::Err(msg.into()))
}

enum FsMode {
    Space,
    Char(char),
    Chars,
    Re(Rc<Regex>),
}

#[derive(Clone)]
enum RsMode {
    Byte(u8),
    Para,
    Re(Rc<Regex>),
}

fn split_with<'s>(mode: &FsMode, s: &'s str) -> Vec<&'s str> {
    match mode {
        FsMode::Space => s.split([' ', '\t', '\n']).filter(|p| !p.is_empty()).collect(),
        _ if s.is_empty() => Vec::new(),
        FsMode::Char(c) => s.split(*c).collect(),
        FsMode::Chars => s.char_indices().map(|(i, c)| &s[i..i + c.len_utf8()]).collect(),
        FsMode::Re(re) => {
            let mut v = Vec::new();
            let mut last = 0;
            for m in re.find_iter(s) {
                if m.start() == m.end() {
                    continue;
                }
                v.push(&s[last..m.start()]);
                last = m.end();
            }
            v.push(&s[last..]);
            v
        }
    }
}

enum Src {
    Stdin,
    Mem,
    Cmd(u32),
}

struct Reader {
    src: Src,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
}

impl Reader {
    fn new(src: Src) -> Reader {
        Reader { src, buf: Vec::new(), pos: 0, eof: false }
    }
    fn mem(data: Vec<u8>) -> Reader {
        Reader { src: Src::Mem, buf: data, pos: 0, eof: true }
    }
}

/// Locate the next record in `d`: (start, end, consumed). None = need more data (or none left at EOF).
fn find_record(d: &[u8], rs: &RsMode, eof: bool) -> Option<(usize, usize, usize)> {
    match rs {
        RsMode::Byte(b) => match d.iter().position(|c| c == b) {
            Some(k) => Some((0, k, k + 1)),
            None if eof && !d.is_empty() => Some((0, d.len(), d.len())),
            None => None,
        },
        RsMode::Para => {
            let s = d.iter().take_while(|&&c| c == b'\n').count();
            if s == d.len() {
                return None;
            }
            match d[s..].windows(2).position(|w| w == b"\n\n") {
                Some(k) => {
                    let end = s + k;
                    let mut j = end;
                    while j < d.len() && d[j] == b'\n' {
                        j += 1;
                    }
                    Some((s, end, j))
                }
                None if eof => {
                    let mut end = d.len();
                    while end > s && d[end - 1] == b'\n' {
                        end -= 1;
                    }
                    Some((s, end, d.len()))
                }
                None => None,
            }
        }
        RsMode::Re(re) => {
            let text = std::str::from_utf8(d).ok()?;
            let m = re.find_iter(text).find(|m| m.start() < m.end());
            match m {
                Some(m) if eof || m.end() < text.len() => Some((0, m.start(), m.end())),
                _ if eof && !d.is_empty() => Some((0, d.len(), d.len())),
                _ => None,
            }
        }
    }
}

async fn read_record<I: AwkIo>(io: &mut I, r: &mut Reader, rs: &RsMode) -> Option<String> {
    loop {
        if matches!(rs, RsMode::Re(_)) {
            if let Err(e) = std::str::from_utf8(&r.buf[r.pos..]) {
                // Normalize invalid UTF-8 (only when it isn't just a char cut at the buffer end).
                if r.eof || e.error_len().is_some() {
                    let fixed = String::from_utf8_lossy(&r.buf[r.pos..]).into_owned().into_bytes();
                    r.buf.truncate(r.pos);
                    r.buf.extend(fixed);
                }
            }
        }
        if let Some((s, e, n)) = find_record(&r.buf[r.pos..], rs, r.eof) {
            let rec = String::from_utf8_lossy(&r.buf[r.pos + s..r.pos + e]).into_owned();
            r.pos += n;
            if r.pos > 65536 && r.pos * 2 > r.buf.len() {
                r.buf.drain(..r.pos);
                r.pos = 0;
            }
            return Some(rec);
        }
        if r.eof {
            r.pos = r.buf.len();
            return None;
        }
        let chunk = match r.src {
            Src::Stdin => io.read_stdin().await,
            Src::Cmd(h) => io.read_in_cmd(h).await,
            Src::Mem => Vec::new(),
        };
        if chunk.is_empty() {
            r.eof = true;
        } else {
            r.buf.extend(chunk);
        }
    }
}

#[derive(Clone, Copy)]
enum OutH {
    Stdout,
    Stderr,
    Io(u32),
}

enum Place {
    Var(VarRef),
    Elem(Rc<RefCell<Array>>, Rc<str>),
    Field(usize),
}

struct MainInput {
    argi: usize,
    cur: Option<Reader>,
    used_file: bool,
}

fn is_assignment(arg: &str) -> Option<(&str, &str)> {
    let (n, v) = arg.split_once('=')?;
    let mut cs = n.chars();
    let first = cs.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') || !cs.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((n, v))
}

const MAX_DEPTH: usize = 2000;

struct Interp<'a, I: AwkIo> {
    io: &'a mut I,
    prog: Rc<Program>,
    globals: Vec<Cell>,
    frames: Vec<Vec<Cell>>,
    record: Rc<str>,
    fields: Vec<Value>,
    nf: usize,
    split_valid: bool,
    fs_mode: Rc<FsMode>,
    rec_fs: Rc<FsMode>,
    rs_mode: RsMode,
    fs_str: Rc<str>,
    rs_str: Rc<str>,
    ofs: Rc<str>,
    ors: Rc<str>,
    subsep: Rc<str>,
    convfmt: Rc<str>,
    ofmt: Rc<str>,
    empty: Rc<str>,
    regex_cache: HashMap<String, Rc<Regex>>,
    range_active: Vec<bool>,
    main: MainInput,
    readers: Vec<(String, Reader)>,
    outputs: Vec<(String, OutH)>,
    seed: f64,
    rng: u64,
    exit_code: i32,
}

impl<'a, I: AwkIo> Interp<'a, I> {
    fn new(io: &'a mut I, prog: Program) -> Self {
        let n = prog.nglobals;
        let nrules = prog.rules.len();
        let mut globals: Vec<Cell> = (0..n).map(|_| Cell::Val(Value::Uninit)).collect();
        let s = |x: &str| Cell::Val(Value::Str(x.into()));
        globals[NR] = Cell::Val(Value::Num(0.0));
        globals[NF] = Cell::Val(Value::Num(0.0));
        globals[FNR] = Cell::Val(Value::Num(0.0));
        globals[FS] = s(" ");
        globals[OFS] = s(" ");
        globals[ORS] = s("\n");
        globals[RS] = s("\n");
        globals[FILENAME] = s("");
        globals[SUBSEP] = s("\x1c");
        globals[RSTART] = Cell::Val(Value::Num(0.0));
        globals[RLENGTH] = Cell::Val(Value::Num(-1.0));
        globals[CONVFMT] = s("%.6g");
        globals[OFMT] = s("%.6g");
        globals[ENVIRON] = Cell::Arr(Rc::default());
        globals[ARGV] = Cell::Arr(Rc::default());
        let fs = Rc::new(FsMode::Space);
        Interp {
            io,
            prog: Rc::new(prog),
            globals,
            frames: Vec::new(),
            record: Rc::from(""),
            fields: Vec::new(),
            nf: 0,
            split_valid: true,
            fs_mode: fs.clone(),
            rec_fs: fs,
            rs_mode: RsMode::Byte(b'\n'),
            fs_str: " ".into(),
            rs_str: "\n".into(),
            ofs: " ".into(),
            ors: "\n".into(),
            subsep: "\x1c".into(),
            convfmt: "%.6g".into(),
            ofmt: "%.6g".into(),
            empty: "".into(),
            regex_cache: HashMap::new(),
            range_active: vec![false; nrules],
            main: MainInput { argi: 1, cur: None, used_file: false },
            readers: Vec::new(),
            outputs: Vec::new(),
            seed: 0.0,
            rng: 0x2545_F491_4F6C_DD1D,
            exit_code: 0,
        }
    }

    // ----- conversions -----

    fn to_s(&self, v: &Value) -> Rc<str> {
        match v {
            Value::Uninit => self.empty.clone(),
            Value::Str(s) | Value::StrNum(s, _) => s.clone(),
            Value::Num(n) => Rc::from(num_to_str(*n, &self.convfmt)),
        }
    }
    fn out_s(&self, v: &Value) -> Rc<str> {
        match v {
            Value::Num(n) => Rc::from(num_to_str(*n, &self.ofmt)),
            _ => self.to_s(v),
        }
    }
    fn compare(&self, a: &Value, b: &Value) -> Option<Ordering> {
        if a.is_numeric() && b.is_numeric() {
            a.num().partial_cmp(&b.num())
        } else {
            Some(self.to_s(a).cmp(&self.to_s(b)))
        }
    }
    fn dyn_regex(&mut self, src: &str) -> R<Rc<Regex>> {
        if let Some(r) = self.regex_cache.get(src) {
            return Ok(r.clone());
        }
        let re = Rc::new(compile_regex(src).map_err(Ctl::Err)?);
        if self.regex_cache.len() > 500 {
            self.regex_cache.clear();
        }
        self.regex_cache.insert(src.to_string(), re.clone());
        Ok(re)
    }
    fn fs_mode_for(&mut self, fs: &str) -> R<FsMode> {
        let mut cs = fs.chars();
        Ok(match (cs.next(), cs.next()) {
            (None, _) => FsMode::Chars,
            (Some(' '), None) => FsMode::Space,
            (Some(c), None) => FsMode::Char(c),
            _ => FsMode::Re(self.dyn_regex(fs)?),
        })
    }
    fn update_fs(&mut self) -> R<()> {
        let fs = self.fs_str.clone();
        let base = self.fs_mode_for(&fs)?;
        let mode = match (&self.rs_mode, base) {
            (RsMode::Para, FsMode::Char(c)) => {
                let src = if c.is_ascii_alphanumeric() { format!("{}|\n", c) } else { format!("\\{}|\n", c) };
                FsMode::Re(self.dyn_regex(&src)?)
            }
            (RsMode::Para, FsMode::Re(_)) => FsMode::Re(self.dyn_regex(&format!("({})|\n", fs))?),
            (_, b) => b,
        };
        self.fs_mode = Rc::new(mode);
        Ok(())
    }

    // ----- variables -----

    fn cell(&mut self, r: VarRef) -> &mut Cell {
        match r {
            VarRef::Global(i) => &mut self.globals[i],
            VarRef::Local(i) => {
                let f = self.frames.last_mut().expect("local outside function");
                &mut f[i]
            }
        }
    }
    fn get_var(&mut self, r: VarRef) -> R<Value> {
        if r == VarRef::Global(NF) {
            self.ensure_split();
            return Ok(Value::Num(self.nf as f64));
        }
        match self.cell(r) {
            Cell::Val(v) => Ok(v.clone()),
            Cell::Arr(_) => rerr("can't use array in scalar context"),
        }
    }
    fn set_var(&mut self, r: VarRef, v: Value) -> R<()> {
        match self.cell(r) {
            Cell::Arr(_) => return rerr("can't assign to array"),
            Cell::Val(slot) => *slot = v.clone(),
        }
        if let VarRef::Global(i) = r {
            if i < SPECIALS.len() {
                match i {
                    NF => {
                        let n = v.num();
                        if n < 0.0 {
                            return rerr("NF set to negative value");
                        }
                        self.set_nf(n as usize);
                    }
                    FS => {
                        self.fs_str = self.to_s(&v);
                        self.update_fs()?;
                    }
                    RS => {
                        let s = self.to_s(&v);
                        self.rs_mode = if s.is_empty() {
                            RsMode::Para
                        } else if s.len() == 1 {
                            RsMode::Byte(s.as_bytes()[0])
                        } else {
                            RsMode::Re(self.dyn_regex(&s)?)
                        };
                        self.rs_str = s;
                        self.update_fs()?;
                    }
                    OFS => self.ofs = self.to_s(&v),
                    ORS => self.ors = self.to_s(&v),
                    SUBSEP => self.subsep = self.to_s(&v),
                    CONVFMT => self.convfmt = self.to_s(&v),
                    OFMT => self.ofmt = self.to_s(&v),
                    _ => {}
                }
            }
        }
        Ok(())
    }
    fn get_array(&mut self, r: VarRef) -> R<Rc<RefCell<Array>>> {
        let c = self.cell(r);
        match c {
            Cell::Arr(a) => Ok(a.clone()),
            Cell::Val(Value::Uninit) => {
                let a: Rc<RefCell<Array>> = Rc::default();
                *c = Cell::Arr(a.clone());
                Ok(a)
            }
            Cell::Val(_) => rerr("can't use scalar as array"),
        }
    }
    fn set_global_num(&mut self, i: usize, n: f64) {
        self.globals[i] = Cell::Val(Value::Num(n));
    }
    fn global_num(&self, i: usize) -> f64 {
        match &self.globals[i] {
            Cell::Val(v) => v.num(),
            Cell::Arr(_) => 0.0,
        }
    }
    fn assign_by_name(&mut self, name: &str, val: &str) -> R<()> {
        if let Some(&i) = self.prog.globals.get(name) {
            self.set_var(VarRef::Global(i), Value::input(&unescape(val)))?;
        }
        Ok(())
    }

    // ----- record & fields -----

    fn set_record(&mut self, s: Rc<str>) {
        self.record = s;
        self.split_valid = false;
        self.rec_fs = self.fs_mode.clone();
    }
    fn ensure_split(&mut self) {
        if self.split_valid {
            return;
        }
        let rec = self.record.clone();
        let mode = self.rec_fs.clone();
        self.fields = split_with(&mode, &rec).into_iter().map(Value::input).collect();
        self.nf = self.fields.len();
        self.split_valid = true;
    }
    fn get_field(&mut self, i: usize) -> Value {
        if i == 0 {
            return Value::input_rc(self.record.clone());
        }
        self.ensure_split();
        self.fields.get(i - 1).cloned().unwrap_or(Value::Uninit)
    }
    fn rebuild(&mut self) {
        let mut s = String::new();
        for (i, f) in self.fields.iter().enumerate() {
            if i > 0 {
                s.push_str(&self.ofs);
            }
            s.push_str(&self.to_s(f));
        }
        self.record = Rc::from(s);
    }
    fn set_field(&mut self, i: usize, v: Value) {
        if i == 0 {
            let s = self.to_s(&v);
            self.set_record(s);
            return;
        }
        self.ensure_split();
        if i > self.nf {
            self.fields.resize(i, Value::Uninit);
            self.nf = i;
        }
        self.fields[i - 1] = v;
        self.rebuild();
    }
    fn set_nf(&mut self, n: usize) {
        self.ensure_split();
        self.fields.resize(n, Value::Uninit);
        self.nf = n;
        self.rebuild();
    }
    fn field_index(&self, v: &Value) -> R<usize> {
        let n = v.num();
        if n < 0.0 || n.is_nan() {
            return rerr(format!("trying to access out of range field {}", n as i64));
        }
        if n > 10_000_000.0 {
            return rerr("field index too large");
        }
        Ok(n as usize)
    }

    // ----- places (lvalues) -----

    async fn place(&mut self, lv: &Expr) -> R<Place> {
        Ok(match lv {
            Expr::Var(r) => Place::Var(*r),
            Expr::Index(r, subs) => {
                let k = self.subscript(subs).await?;
                Place::Elem(self.get_array(*r)?, k)
            }
            Expr::Field(e) => {
                let v = self.ev(e).await?;
                Place::Field(self.field_index(&v)?)
            }
            _ => return rerr("assignment to non-lvalue"),
        })
    }
    fn get_place(&mut self, p: &Place) -> R<Value> {
        match p {
            Place::Var(r) => self.get_var(*r),
            Place::Elem(a, k) => Ok(a.borrow_mut().get_or_create(k.clone())),
            Place::Field(i) => Ok(self.get_field(*i)),
        }
    }
    fn set_place(&mut self, p: &Place, v: Value) -> R<()> {
        match p {
            Place::Var(r) => self.set_var(*r, v),
            Place::Elem(a, k) => {
                a.borrow_mut().set(k.clone(), v);
                Ok(())
            }
            Place::Field(i) => {
                self.set_field(*i, v);
                Ok(())
            }
        }
    }
    async fn subscript(&mut self, subs: &[Expr]) -> R<Rc<str>> {
        if subs.len() == 1 {
            let v = self.ev(&subs[0]).await?;
            return Ok(self.to_s(&v));
        }
        let mut s = String::new();
        for (i, e) in subs.iter().enumerate() {
            if i > 0 {
                s.push_str(&self.subsep);
            }
            let v = self.ev(e).await?;
            s.push_str(&self.to_s(&v));
        }
        Ok(Rc::from(s))
    }
}

fn arith(op: BinOp, a: f64, b: f64) -> R<f64> {
    Ok(match op {
        BinOp::Add => a + b,
        BinOp::Sub => a - b,
        BinOp::Mul => a * b,
        BinOp::Div => {
            if b == 0.0 {
                return rerr("division by zero");
            }
            a / b
        }
        BinOp::Mod => {
            if b == 0.0 {
                return rerr("division by zero in %");
            }
            a % b
        }
        BinOp::Pow => a.powf(b),
    })
}

enum ReplPart {
    Lit(String),
    Match,
}

fn parse_repl(repl: &str) -> Vec<ReplPart> {
    let mut parts = Vec::new();
    let mut lit = String::new();
    let mut cs = repl.chars().peekable();
    while let Some(c) = cs.next() {
        match c {
            '\\' if matches!(cs.peek(), Some('&') | Some('\\')) => lit.push(cs.next().unwrap_or('\\')),
            '&' => {
                if !lit.is_empty() {
                    parts.push(ReplPart::Lit(std::mem::take(&mut lit)));
                }
                parts.push(ReplPart::Match);
            }
            c => lit.push(c),
        }
    }
    if !lit.is_empty() {
        parts.push(ReplPart::Lit(lit));
    }
    parts
}

/// sub/gsub core: returns (new string, number of replacements).
fn substitute(re: &Regex, s: &str, repl: &str, global: bool) -> (String, usize) {
    let parts = parse_repl(repl);
    let mut out = String::new();
    let mut i = 0;
    let mut n = 0;
    let mut last_end: Option<usize> = None;
    while i <= s.len() {
        let Some(m) = re.find_at(s, i) else { break };
        if m.start() == m.end() && last_end == Some(m.start()) {
            // Empty match right after the previous match: skip one char.
            match s[m.start()..].chars().next() {
                Some(c) => {
                    out.push_str(&s[i..m.start() + c.len_utf8()]);
                    i = m.start() + c.len_utf8();
                    continue;
                }
                None => break,
            }
        }
        out.push_str(&s[i..m.start()]);
        for p in &parts {
            match p {
                ReplPart::Lit(l) => out.push_str(l),
                ReplPart::Match => out.push_str(m.as_str()),
            }
        }
        n += 1;
        last_end = Some(m.end());
        if m.start() == m.end() {
            match s[m.start()..].chars().next() {
                Some(c) => {
                    out.push(c);
                    i = m.start() + c.len_utf8();
                }
                None => i = s.len() + 1,
            }
        } else {
            i = m.end();
        }
        if !global {
            break;
        }
    }
    if i <= s.len() {
        out.push_str(&s[i..]);
    }
    (out, n)
}

impl<I: AwkIo> Interp<'_, I> {
    /// Evaluate, with an unboxed fast path for leaves.
    async fn ev(&mut self, e: &Expr) -> R<Value> {
        match e {
            Expr::Num(n) => Ok(Value::Num(*n)),
            Expr::Str(s) => Ok(Value::Str(s.clone())),
            Expr::Var(r) => self.get_var(*r),
            Expr::Field(b) if matches!(**b, Expr::Num(_)) => {
                let Expr::Num(n) = **b else { unreachable!() };
                let i = self.field_index(&Value::Num(n))?;
                Ok(self.get_field(i))
            }
            _ => self.eval(e).await,
        }
    }

    fn eval<'b>(&'b mut self, e: &'b Expr) -> LocalBoxFuture<'b, R<Value>> {
        Box::pin(self.eval_inner(e))
    }

    async fn regex_of(&mut self, e: &Expr) -> R<Rc<Regex>> {
        if let Expr::Regex(i) = e {
            return Ok(self.prog.regexes[*i].clone());
        }
        let v = self.ev(e).await?;
        let s = self.to_s(&v);
        self.dyn_regex(&s)
    }

    async fn eval_inner(&mut self, e: &Expr) -> R<Value> {
        let bool_v = |b: bool| Value::Num(if b { 1.0 } else { 0.0 });
        Ok(match e {
            Expr::Num(n) => Value::Num(*n),
            Expr::Str(s) => Value::Str(s.clone()),
            Expr::Regex(i) => {
                let re = self.prog.regexes[*i].clone();
                bool_v(re.is_match(&self.record))
            }
            Expr::Var(r) => self.get_var(*r)?,
            Expr::Index(r, subs) => {
                let k = self.subscript(subs).await?;
                let a = self.get_array(*r)?;
                let v = a.borrow_mut().get_or_create(k);
                v
            }
            Expr::Field(e) => {
                let v = self.ev(e).await?;
                let i = self.field_index(&v)?;
                self.get_field(i)
            }
            Expr::Assign(op, lv, rhs) => {
                let p = self.place(lv).await?;
                let v = match op {
                    None => self.ev(rhs).await?,
                    Some(op) => {
                        let cur = self.get_place(&p)?.num();
                        let r = self.ev(rhs).await?.num();
                        Value::Num(arith(*op, cur, r)?)
                    }
                };
                self.set_place(&p, v.clone())?;
                v
            }
            Expr::Cond(c, a, b) => {
                if self.ev(c).await?.truthy() {
                    self.ev(a).await?
                } else {
                    self.ev(b).await?
                }
            }
            Expr::And(a, b) => bool_v(self.ev(a).await?.truthy() && self.ev(b).await?.truthy()),
            Expr::Or(a, b) => bool_v(self.ev(a).await?.truthy() || self.ev(b).await?.truthy()),
            Expr::Not(a) => bool_v(!self.ev(a).await?.truthy()),
            Expr::Neg(a) => Value::Num(-self.ev(a).await?.num()),
            Expr::Pos(a) => Value::Num(self.ev(a).await?.num()),
            Expr::Bin(op, a, b) => {
                let l = self.ev(a).await?.num();
                let r = self.ev(b).await?.num();
                Value::Num(arith(*op, l, r)?)
            }
            Expr::Cmp(op, a, b) => {
                let l = self.ev(a).await?;
                let r = self.ev(b).await?;
                let o = self.compare(&l, &r);
                bool_v(match op {
                    CmpOp::Lt => o == Some(Ordering::Less),
                    CmpOp::Le => matches!(o, Some(Ordering::Less | Ordering::Equal)),
                    CmpOp::Gt => o == Some(Ordering::Greater),
                    CmpOp::Ge => matches!(o, Some(Ordering::Greater | Ordering::Equal)),
                    CmpOp::Eq => o == Some(Ordering::Equal),
                    CmpOp::Ne => o != Some(Ordering::Equal),
                })
            }
            Expr::Match(neg, a, b) => {
                let v = self.ev(a).await?;
                let s = self.to_s(&v);
                let re = self.regex_of(b).await?;
                bool_v(re.is_match(&s) != *neg)
            }
            Expr::Concat(a, b) => {
                let l = self.ev(a).await?;
                let r = self.ev(b).await?;
                let mut s = String::from(&*self.to_s(&l));
                s.push_str(&self.to_s(&r));
                Value::Str(s.into())
            }
            Expr::In(subs, r) => {
                let k = self.subscript(subs).await?;
                let a = self.get_array(*r)?;
                let b = a.borrow().contains(&k);
                bool_v(b)
            }
            Expr::Incr(pre, d, lv) => {
                let p = self.place(lv).await?;
                let old = self.get_place(&p)?.num();
                self.set_place(&p, Value::Num(old + d))?;
                Value::Num(if *pre { old + d } else { old })
            }
            Expr::Call(fi, args) => self.call_user(*fi, args).await?,
            Expr::Builtin(b, args) => self.builtin(*b, args).await?,
            Expr::Getline(src, var) => self.getline(src, var.as_deref()).await?,
            Expr::Group(_) => return rerr("syntax error: unexpected parenthesized list"),
        })
    }

    async fn call_user(&mut self, fi: usize, args: &[Expr]) -> R<Value> {
        let prog = self.prog.clone();
        let f = &prog.funcs[fi];
        if args.len() > f.nparams {
            return rerr(format!("function called with {} args, accepts only {}", args.len(), f.nparams));
        }
        let mut frame = Vec::with_capacity(f.nparams);
        for (i, a) in args.iter().enumerate() {
            let cell = match a {
                Expr::Var(r) => {
                    let c = self.cell(*r);
                    let pass_arr =
                        matches!(c, Cell::Arr(_)) || (f.array_params[i] && matches!(c, Cell::Val(Value::Uninit)));
                    if pass_arr && *r != VarRef::Global(NF) {
                        Cell::Arr(self.get_array(*r)?)
                    } else {
                        Cell::Val(self.get_var(*r)?)
                    }
                }
                _ => Cell::Val(self.ev(a).await?),
            };
            frame.push(cell);
        }
        while frame.len() < f.nparams {
            frame.push(Cell::Val(Value::Uninit));
        }
        if self.frames.len() >= MAX_DEPTH {
            return rerr("function call nesting too deep");
        }
        self.frames.push(frame);
        let r = self.exec_block(&f.body).await;
        self.frames.pop();
        match r {
            Ok(()) => Ok(Value::Uninit),
            Err(Ctl::Return(v)) => Ok(v),
            Err(Ctl::Break) | Err(Ctl::Continue) => Ok(Value::Uninit),
            Err(e) => Err(e),
        }
    }

    async fn str_arg(&mut self, e: &Expr) -> R<Rc<str>> {
        let v = self.ev(e).await?;
        Ok(self.to_s(&v))
    }

    async fn num_arg(&mut self, e: &Expr) -> R<f64> {
        Ok(self.ev(e).await?.num())
    }

    fn reseed(&mut self, seed: f64) {
        self.seed = seed;
        self.rng = (seed.to_bits() ^ 0x9E37_79B9_7F4A_7C15).max(1);
    }

    fn next_rand(&mut self) -> f64 {
        let mut x = self.rng;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.rng = x;
        (x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    }

    async fn builtin(&mut self, b: Bi, args: &[Expr]) -> R<Value> {
        let num = Value::Num;
        Ok(match b {
            Bi::Length => match args.first() {
                None => num(char_len(&self.record) as f64),
                Some(Expr::Var(r)) if matches!(self.cell(*r), Cell::Arr(_)) => {
                    let a = self.get_array(*r)?;
                    let n = a.borrow().len();
                    num(n as f64)
                }
                Some(e) => num(char_len(&self.str_arg(e).await?) as f64),
            },
            Bi::Substr => {
                let s = self.str_arg(&args[0]).await?;
                let m = self.num_arg(&args[1]).await?;
                let len = char_len(&s) as f64;
                let start = m.round();
                let end = match args.get(2) {
                    Some(e) => {
                        let n = self.num_arg(e).await?;
                        if n.is_nan() {
                            start
                        } else {
                            start + n.round()
                        }
                    }
                    None => f64::INFINITY,
                };
                let begin = if start.is_nan() { 1.0 } else { start.max(1.0) };
                let end = end.min(len + 1.0);
                if end <= begin {
                    Value::Str(self.empty.clone())
                } else {
                    Value::Str(char_slice(&s, begin as usize - 1, end as usize - 1).into())
                }
            }
            Bi::Index => {
                let s = self.str_arg(&args[0]).await?;
                let t = self.str_arg(&args[1]).await?;
                num(match s.find(&*t) {
                    Some(p) if !t.is_empty() => (char_idx(&s, p) + 1) as f64,
                    _ => 0.0,
                })
            }
            Bi::Split => {
                let s = self.str_arg(&args[0]).await?;
                let Expr::Var(r) = &args[1] else { return rerr("split: second argument is not an array") };
                let mode = match args.get(2) {
                    Some(Expr::Regex(i)) => Rc::new(FsMode::Re(self.prog.regexes[*i].clone())),
                    Some(e) => {
                        let f = self.str_arg(e).await?;
                        Rc::new(self.fs_mode_for(&f)?)
                    }
                    None => {
                        let f = self.fs_str.clone();
                        Rc::new(self.fs_mode_for(&f)?)
                    }
                };
                let a = self.get_array(*r)?;
                let pieces = split_with(&mode, &s);
                let mut arr = a.borrow_mut();
                arr.clear();
                for (i, p) in pieces.iter().enumerate() {
                    arr.set(Rc::from((i + 1).to_string()), Value::input(p));
                }
                num(pieces.len() as f64)
            }
            Bi::Sub | Bi::Gsub => {
                let re = self.regex_of(&args[0]).await?;
                let repl = self.str_arg(&args[1]).await?;
                let (place, target) = match args.get(2) {
                    Some(e) if e.is_lvalue() => {
                        let p = self.place(e).await?;
                        let v = self.get_place(&p)?;
                        (Some(p), self.to_s(&v))
                    }
                    Some(e) => (None, self.str_arg(e).await?),
                    None => (Some(Place::Field(0)), self.record.clone()),
                };
                let (out, n) = substitute(&re, &target, &repl, b == Bi::Gsub);
                if n > 0 {
                    if let Some(p) = place {
                        self.set_place(&p, Value::Str(out.into()))?;
                    }
                }
                num(n as f64)
            }
            Bi::Match => {
                let s = self.str_arg(&args[0]).await?;
                let re = self.regex_of(&args[1]).await?;
                let caps = re.captures(&s);
                let (rstart, rlen) = match &caps {
                    Some(c) => {
                        let m = c.get(0).expect("group 0");
                        ((char_idx(&s, m.start()) + 1) as f64, char_len(m.as_str()) as f64)
                    }
                    None => (0.0, -1.0),
                };
                self.set_global_num(RSTART, rstart);
                self.set_global_num(RLENGTH, rlen);
                if let Some(Expr::Var(r)) = args.get(2) {
                    let a = self.get_array(*r)?;
                    let mut arr = a.borrow_mut();
                    arr.clear();
                    if let Some(c) = &caps {
                        for (i, g) in c.iter().enumerate() {
                            if let Some(g) = g {
                                arr.set(Rc::from(i.to_string()), Value::input(g.as_str()));
                            }
                        }
                    }
                }
                num(rstart)
            }
            Bi::Sprintf => {
                let f = self.str_arg(&args[0]).await?;
                let mut vals = Vec::with_capacity(args.len() - 1);
                for a in &args[1..] {
                    vals.push(self.ev(a).await?);
                }
                Value::Str(format(&f, &vals, &self.convfmt).into())
            }
            Bi::Sin => num(self.num_arg(&args[0]).await?.sin()),
            Bi::Cos => num(self.num_arg(&args[0]).await?.cos()),
            Bi::Atan2 => {
                let y = self.num_arg(&args[0]).await?;
                let x = self.num_arg(&args[1]).await?;
                num(y.atan2(x))
            }
            Bi::Exp => num(self.num_arg(&args[0]).await?.exp()),
            Bi::Log => num(self.num_arg(&args[0]).await?.ln()),
            Bi::Sqrt => num(self.num_arg(&args[0]).await?.sqrt()),
            Bi::Int => num(self.num_arg(&args[0]).await?.trunc()),
            Bi::Rand => num(self.next_rand()),
            Bi::Srand => {
                let prev = self.seed;
                let s = match args.first() {
                    Some(e) => self.num_arg(e).await?,
                    None => self.io.now().trunc(),
                };
                self.reseed(s);
                num(prev)
            }
            Bi::Tolower => Value::Str(self.str_arg(&args[0]).await?.to_lowercase().into()),
            Bi::Toupper => Value::Str(self.str_arg(&args[0]).await?.to_uppercase().into()),
            Bi::System => {
                let cmd = self.str_arg(&args[0]).await?;
                self.io.flush();
                num(self.io.system(&cmd).await as f64)
            }
            Bi::Close => {
                let name = self.str_arg(&args[0]).await?;
                num(self.close_stream(&name).await as f64)
            }
            Bi::Fflush => {
                for a in args {
                    self.ev(a).await?;
                }
                self.io.flush();
                num(0.0)
            }
        })
    }

    // ----- input -----

    async fn open_next_main(&mut self) -> R<bool> {
        loop {
            let argc = self.global_num(ARGC).max(0.0) as usize;
            if self.main.argi >= argc {
                if self.main.used_file {
                    return Ok(false);
                }
                self.main.used_file = true;
                self.main.cur = Some(Reader::new(Src::Stdin));
                self.set_global_num(FNR, 0.0);
                return Ok(true);
            }
            let i = self.main.argi;
            self.main.argi += 1;
            let argv = self.get_array(VarRef::Global(ARGV))?;
            let arg = {
                let a = argv.borrow();
                match a.map.get(i.to_string().as_str()).and_then(|&k| a.items[k].as_ref()) {
                    Some((_, v)) => self.to_s(v),
                    None => continue,
                }
            };
            if arg.is_empty() {
                continue;
            }
            if let Some((n, v)) = is_assignment(&arg) {
                self.assign_by_name(n, v)?;
                continue;
            }
            self.main.used_file = true;
            let reader = if &*arg == "-" || &*arg == "/dev/stdin" {
                Reader::new(Src::Stdin)
            } else {
                match self.io.read_file(&arg) {
                    Ok(d) => Reader::mem(d),
                    Err(e) => {
                        self.io.stderr(format!("awk: cannot open \"{}\" ({})\n", arg, e).as_bytes());
                        self.exit_code = 2;
                        continue;
                    }
                }
            };
            self.globals[FILENAME] = Cell::Val(Value::Str(arg));
            self.set_global_num(FNR, 0.0);
            self.main.cur = Some(reader);
            return Ok(true);
        }
    }

    async fn next_main_record(&mut self) -> R<Option<String>> {
        loop {
            if self.main.cur.is_none() && !self.open_next_main().await? {
                return Ok(None);
            }
            let Some(r) = self.main.cur.as_mut() else { continue };
            match read_record(&mut *self.io, r, &self.rs_mode).await {
                Some(rec) => {
                    let nr = self.global_num(NR);
                    self.set_global_num(NR, nr + 1.0);
                    let fnr = self.global_num(FNR);
                    self.set_global_num(FNR, fnr + 1.0);
                    return Ok(Some(rec));
                }
                None => self.main.cur = None,
            }
        }
    }

    async fn getline(&mut self, src: &GetSrc, var: Option<&Expr>) -> R<Value> {
        let rec = match src {
            GetSrc::Main => match self.next_main_record().await? {
                Some(r) => r,
                None => return Ok(Value::Num(0.0)),
            },
            GetSrc::File(e) | GetSrc::Cmd(e) => {
                let is_cmd = matches!(src, GetSrc::Cmd(_));
                let name = self.str_arg(e).await?.to_string();
                if !self.readers.iter().any(|(n, _)| *n == name) {
                    let r = if is_cmd {
                        self.io.flush();
                        match self.io.open_in_cmd(&name) {
                            Ok(h) => Reader::new(Src::Cmd(h)),
                            Err(_) => return Ok(Value::Num(-1.0)),
                        }
                    } else if name == "-" || name == "/dev/stdin" {
                        Reader::new(Src::Stdin)
                    } else {
                        match self.io.read_file(&name) {
                            Ok(d) => Reader::mem(d),
                            Err(_) => return Ok(Value::Num(-1.0)),
                        }
                    };
                    self.readers.push((name.clone(), r));
                }
                let Some(idx) = self.readers.iter().position(|(n, _)| *n == name) else {
                    return Ok(Value::Num(-1.0));
                };
                let r = &mut self.readers[idx].1;
                match read_record(&mut *self.io, r, &self.rs_mode).await {
                    Some(rec) => {
                        if is_cmd {
                            let nr = self.global_num(NR);
                            self.set_global_num(NR, nr + 1.0);
                        }
                        rec
                    }
                    None => return Ok(Value::Num(0.0)),
                }
            }
        };
        match var {
            Some(lv) => {
                let p = self.place(lv).await?;
                self.set_place(&p, Value::input(&rec))?;
            }
            None => self.set_record(Rc::from(rec)),
        }
        Ok(Value::Num(1.0))
    }

    // ----- output -----

    async fn out_handle(&mut self, redir: &Redir) -> R<OutH> {
        let (e, append, pipe) = match redir {
            Redir::File(e) => (e, false, false),
            Redir::Append(e) => (e, true, false),
            Redir::Pipe(e) => (e, false, true),
        };
        let name = self.str_arg(e).await?.to_string();
        if let Some((_, h)) = self.outputs.iter().find(|(n, _)| *n == name) {
            return Ok(*h);
        }
        let h = match name.as_str() {
            "/dev/stdout" | "-" if !pipe => OutH::Stdout,
            "/dev/stderr" if !pipe => OutH::Stderr,
            _ => {
                let r = if pipe {
                    self.io.flush();
                    self.io.open_out_pipe(&name)
                } else {
                    self.io.open_out(&name, append)
                };
                match r {
                    Ok(h) => OutH::Io(h),
                    Err(err) => return rerr(format!("can't redirect to {} ({})", name, err)),
                }
            }
        };
        self.outputs.push((name, h));
        Ok(h)
    }

    async fn write_out(&mut self, redir: &Option<Redir>, data: &[u8]) -> R<()> {
        let h = match redir {
            None => OutH::Stdout,
            Some(r) => self.out_handle(r).await?,
        };
        match h {
            OutH::Stdout => self.io.stdout(data),
            OutH::Stderr => self.io.stderr(data),
            OutH::Io(h) => self.io.write_out(h, data),
        }
        Ok(())
    }

    async fn close_stream(&mut self, name: &str) -> i32 {
        if let Some(i) = self.outputs.iter().position(|(n, _)| n == name) {
            let (_, h) = self.outputs.remove(i);
            return match h {
                OutH::Io(h) => {
                    self.io.flush();
                    self.io.close_out(h).await
                }
                _ => {
                    self.io.flush();
                    0
                }
            };
        }
        if let Some(i) = self.readers.iter().position(|(n, _)| n == name) {
            let (_, r) = self.readers.remove(i);
            return match r.src {
                Src::Cmd(h) => self.io.close_in_cmd(h).await,
                _ => 0,
            };
        }
        -1
    }

    async fn close_all(&mut self) {
        self.io.flush();
        while let Some((name, _)) = self.outputs.first() {
            let name = name.clone();
            self.close_stream(&name).await;
        }
        while let Some((name, _)) = self.readers.first() {
            let name = name.clone();
            self.close_stream(&name).await;
        }
        self.io.flush();
    }

    // ----- statements -----

    fn exec<'b>(&'b mut self, s: &'b Stmt) -> LocalBoxFuture<'b, R<()>> {
        Box::pin(self.exec_inner(s))
    }

    async fn exec_block(&mut self, b: &[Stmt]) -> R<()> {
        for s in b {
            self.exec(s).await?;
        }
        Ok(())
    }

    async fn exec_inner(&mut self, s: &Stmt) -> R<()> {
        match s {
            Stmt::Expr(e) => {
                self.ev(e).await?;
            }
            Stmt::Print(args, redir) => {
                let mut line = String::new();
                if args.is_empty() {
                    line.push_str(&self.record);
                } else {
                    for (i, a) in args.iter().enumerate() {
                        if i > 0 {
                            line.push_str(&self.ofs);
                        }
                        let v = self.ev(a).await?;
                        line.push_str(&self.out_s(&v));
                    }
                }
                line.push_str(&self.ors);
                self.write_out(redir, line.as_bytes()).await?;
            }
            Stmt::Printf(args, redir) => {
                let f = self.str_arg(&args[0]).await?;
                let mut vals = Vec::with_capacity(args.len());
                for a in &args[1..] {
                    vals.push(self.ev(a).await?);
                }
                let out = format(&f, &vals, &self.convfmt);
                self.write_out(redir, out.as_bytes()).await?;
            }
            Stmt::If(c, t, e) => {
                if self.ev(c).await?.truthy() {
                    self.exec(t).await?;
                } else if let Some(e) = e {
                    self.exec(e).await?;
                }
            }
            Stmt::While(c, body) => {
                while self.ev(c).await?.truthy() {
                    match self.exec(body).await {
                        Ok(()) | Err(Ctl::Continue) => {}
                        Err(Ctl::Break) => break,
                        Err(e) => return Err(e),
                    }
                }
            }
            Stmt::Do(body, c) => loop {
                match self.exec(body).await {
                    Ok(()) | Err(Ctl::Continue) => {}
                    Err(Ctl::Break) => break,
                    Err(e) => return Err(e),
                }
                if !self.ev(c).await?.truthy() {
                    break;
                }
            },
            Stmt::For(init, cond, step, body) => {
                if let Some(i) = init {
                    self.ev(i).await?;
                }
                loop {
                    if let Some(c) = cond {
                        if !self.ev(c).await?.truthy() {
                            break;
                        }
                    }
                    match self.exec(body).await {
                        Ok(()) | Err(Ctl::Continue) => {}
                        Err(Ctl::Break) => break,
                        Err(e) => return Err(e),
                    }
                    if let Some(s) = step {
                        self.ev(s).await?;
                    }
                }
            }
            Stmt::ForIn(v, a, body) => {
                let arr = self.get_array(*a)?;
                let keys = arr.borrow().keys();
                for k in keys {
                    if !arr.borrow().contains(&k) {
                        continue;
                    }
                    self.set_var(*v, Value::Str(k))?;
                    match self.exec(body).await {
                        Ok(()) | Err(Ctl::Continue) => {}
                        Err(Ctl::Break) => break,
                        Err(e) => return Err(e),
                    }
                }
            }
            Stmt::Block(b) => self.exec_block(b).await?,
            Stmt::Next => return Err(Ctl::Next),
            Stmt::NextFile => return Err(Ctl::NextFile),
            Stmt::Break => return Err(Ctl::Break),
            Stmt::Continue => return Err(Ctl::Continue),
            Stmt::Exit(e) => {
                if let Some(e) = e {
                    self.exit_code = self.num_arg(e).await? as i32;
                }
                return Err(Ctl::Exit);
            }
            Stmt::Return(e) => {
                let v = match e {
                    Some(e) => self.ev(e).await?,
                    None => Value::Uninit,
                };
                return Err(Ctl::Return(v));
            }
            Stmt::Delete(r, subs) => {
                let arr = self.get_array(*r)?;
                match subs {
                    None => arr.borrow_mut().clear(),
                    Some(subs) => {
                        let k = self.subscript(subs).await?;
                        arr.borrow_mut().remove(&k);
                    }
                }
            }
        }
        Ok(())
    }

    // ----- main loop -----

    async fn rule_matches(&mut self, ri: usize, p: &Pattern) -> R<bool> {
        Ok(match p {
            Pattern::All => true,
            Pattern::Expr(e) => self.ev(e).await?.truthy(),
            Pattern::Range(a, b) => {
                if !self.range_active[ri] {
                    if !self.ev(a).await?.truthy() {
                        return Ok(false);
                    }
                    if !self.ev(b).await?.truthy() {
                        self.range_active[ri] = true;
                    }
                } else if self.ev(b).await?.truthy() {
                    self.range_active[ri] = false;
                }
                true
            }
        })
    }

    async fn run_rule(&mut self, ri: usize, rule: &Rule) -> R<()> {
        if !self.rule_matches(ri, &rule.pattern).await? {
            return Ok(());
        }
        match &rule.action {
            Some(b) => self.exec_block(b).await,
            None => {
                let mut line = String::from(&*self.record);
                line.push_str(&self.ors);
                self.io.stdout(line.as_bytes());
                Ok(())
            }
        }
    }

    async fn run_main(&mut self) -> R<()> {
        let prog = self.prog.clone();
        let mut exiting = false;
        for b in &prog.begin {
            match self.exec_block(b).await {
                Err(Ctl::Exit) => {
                    exiting = true;
                    break;
                }
                Err(e @ Ctl::Err(_)) => return Err(e),
                _ => {}
            }
        }
        if !exiting && (!prog.rules.is_empty() || !prog.end.is_empty()) {
            'records: while let Some(rec) = self.next_main_record().await? {
                self.set_record(Rc::from(rec));
                for (ri, rule) in prog.rules.iter().enumerate() {
                    match self.run_rule(ri, rule).await {
                        Ok(()) => {}
                        Err(Ctl::Next) => continue 'records,
                        Err(Ctl::NextFile) => {
                            self.main.cur = None;
                            continue 'records;
                        }
                        Err(Ctl::Exit) => break 'records,
                        Err(e @ Ctl::Err(_)) => return Err(e),
                        Err(_) => {}
                    }
                }
            }
        }
        for b in &prog.end {
            match self.exec_block(b).await {
                Err(Ctl::Exit) => break,
                Err(e @ Ctl::Err(_)) => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }

    async fn run(&mut self) -> i32 {
        if let Err(Ctl::Err(msg)) = self.run_main().await {
            self.io.stderr(format!("awk: {}\n", msg).as_bytes());
            self.exit_code = 2;
        }
        self.close_all().await;
        self.exit_code
    }
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const USAGE: &str = "usage: awk [-F fs][-v var=value][prog | -f progfile][file ...]\n";

async fn run_awk<I: AwkIo>(io: &mut I, argv: &[String], env: &[(String, String)]) -> i32 {
    let mut fs: Option<String> = None;
    let mut assigns: Vec<String> = Vec::new();
    let mut progfiles: Vec<String> = Vec::new();
    let mut i = 1;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--" {
            i += 1;
            break;
        }
        if a == "-" || !a.starts_with('-') {
            break;
        }
        if a == "--version" || a == "-V" {
            io.stdout(b"awk (OpenWebContainer) 1.0\n");
            return 0;
        }
        let opt = &a[1..2];
        if !matches!(opt, "F" | "v" | "f") {
            io.stderr(format!("awk: unknown option {}\n{}", a, USAGE).as_bytes());
            return 2;
        }
        let val = if a.len() > 2 {
            a[2..].to_string()
        } else {
            i += 1;
            match argv.get(i) {
                Some(v) => v.clone(),
                None => {
                    io.stderr(format!("awk: option {} requires an argument\n{}", a, USAGE).as_bytes());
                    return 2;
                }
            }
        };
        match opt {
            "F" => fs = Some(if val == "t" { "\t".into() } else { unescape(&val) }),
            "v" => {
                if is_assignment(&val).is_none() {
                    io.stderr(format!("awk: invalid -v argument: {}\n", val).as_bytes());
                    return 2;
                }
                assigns.push(val);
            }
            _ => progfiles.push(val),
        }
        i += 1;
    }
    let src = if progfiles.is_empty() {
        match argv.get(i) {
            Some(p) => {
                i += 1;
                p.clone()
            }
            None => {
                io.stderr(USAGE.as_bytes());
                return 2;
            }
        }
    } else {
        let mut s = String::new();
        for f in &progfiles {
            match io.read_file(f) {
                Ok(d) => {
                    s.push_str(&String::from_utf8_lossy(&d));
                    s.push('\n');
                }
                Err(e) => {
                    io.stderr(format!("awk: can't open file {}: {}\n", f, e).as_bytes());
                    return 2;
                }
            }
        }
        s
    };
    let prog = match parse_program(&src) {
        Ok(p) => p,
        Err(e) => {
            io.stderr(format!("awk: {}\n", e).as_bytes());
            return 2;
        }
    };
    let operands = &argv[i.min(argv.len())..];
    let mut it = Interp::new(io, prog);
    if let Cell::Arr(a) = &it.globals[ENVIRON] {
        let mut a = a.borrow_mut();
        for (k, v) in env {
            a.set(Rc::from(k.as_str()), Value::input(v));
        }
    }
    if let Cell::Arr(a) = &it.globals[ARGV] {
        let mut a = a.borrow_mut();
        a.set(Rc::from("0"), Value::Str("awk".into()));
        for (k, v) in operands.iter().enumerate() {
            a.set(Rc::from((k + 1).to_string()), Value::input(v));
        }
    }
    it.set_global_num(ARGC, (operands.len() + 1) as f64);
    let setup = (|| -> R<()> {
        if let Some(fs) = fs {
            it.set_var(VarRef::Global(FS), Value::Str(fs.into()))?;
        }
        for a in &assigns {
            if let Some((n, v)) = is_assignment(a) {
                it.assign_by_name(n, v)?;
            }
        }
        Ok(())
    })();
    if let Err(Ctl::Err(e)) = setup {
        it.io.stderr(format!("awk: {}\n", e).as_bytes());
        return 2;
    }
    it.run().await
}

// ---------------------------------------------------------------------------
// Kernel-backed I/O
// ---------------------------------------------------------------------------

enum KOut {
    File(Rc<OpenFile>),
    Pipe(Rc<OpenFile>, Pid),
}

struct KIn {
    r: Rc<OpenFile>,
    pid: Pid,
}

struct KernelIo {
    ctx: Ctx,
    buf: Vec<u8>,
    outs: Vec<Option<KOut>>,
    ins: Vec<Option<KIn>>,
}

impl KernelIo {
    fn spawn_sh(&self, cmd: &str, stdin: Rc<OpenFile>, stdout: Rc<OpenFile>) -> Result<Pid, String> {
        let ctx = &self.ctx;
        let opts = SpawnOpts {
            argv: vec!["sh".into(), "-c".into(), cmd.into()],
            cwd: ctx.cwd.clone(),
            env: ctx.env.clone(),
            stdin,
            stdout,
            stderr: ctx.stderr.clone(),
            ppid: ctx.pid,
            pgid: ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid),
        };
        ctx.k.spawn(opts).map_err(|e| super::errno_msg(e).to_string())
    }
    async fn wait(&self, pid: Pid) -> i32 {
        match self.ctx.k.wait(pid) {
            Some(w) => w.await,
            None => 0,
        }
    }
}

impl AwkIo for KernelIo {
    fn stdout(&mut self, b: &[u8]) {
        self.buf.extend_from_slice(b);
        if self.buf.len() >= 32768 {
            self.flush();
        }
    }
    fn stderr(&mut self, b: &[u8]) {
        self.flush();
        let _ = self.ctx.k.write_fd(&self.ctx.stderr, b);
    }
    fn flush(&mut self) {
        if !self.buf.is_empty() {
            self.ctx.out_bytes(&self.buf);
            self.buf.clear();
        }
    }
    fn now(&self) -> f64 {
        self.ctx.k.0.host.now() / 1000.0
    }
    fn read_stdin(&mut self) -> LocalBoxFuture<'_, Vec<u8>> {
        self.flush();
        Box::pin(self.ctx.read(65536))
    }
    fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String> {
        let abs = self.ctx.abs(path);
        let vfs = self.ctx.k.vfs();
        vfs.read_file(&abs).map(|d| d.to_vec()).map_err(|e| super::errno_msg(e).to_string())
    }
    fn open_out(&mut self, path: &str, append: bool) -> Result<u32, String> {
        let abs = self.ctx.abs(path);
        let f =
            self.ctx.k.open_file(&abs, if append { "a" } else { "w" }).map_err(|e| super::errno_msg(e).to_string())?;
        self.outs.push(Some(KOut::File(f)));
        Ok(self.outs.len() as u32 - 1)
    }
    fn open_out_pipe(&mut self, cmd: &str) -> Result<u32, String> {
        self.flush();
        let (r, w) = Pipe::new();
        let pid = self.spawn_sh(cmd, Rc::new(OpenFile::PipeR(r)), self.ctx.stdout.clone())?;
        self.outs.push(Some(KOut::Pipe(Rc::new(OpenFile::PipeW(w)), pid)));
        Ok(self.outs.len() as u32 - 1)
    }
    fn write_out(&mut self, h: u32, b: &[u8]) {
        if let Some(Some(KOut::File(f) | KOut::Pipe(f, _))) = self.outs.get(h as usize) {
            let _ = self.ctx.k.write_fd(f, b);
        }
    }
    fn close_out(&mut self, h: u32) -> LocalBoxFuture<'_, i32> {
        self.flush();
        let slot = self.outs.get_mut(h as usize).and_then(|s| s.take());
        Box::pin(async move {
            match slot {
                Some(KOut::Pipe(w, pid)) => {
                    drop(w);
                    self.wait(pid).await
                }
                _ => 0,
            }
        })
    }
    fn open_in_cmd(&mut self, cmd: &str) -> Result<u32, String> {
        self.flush();
        let (r, w) = Pipe::new();
        let pid = self.spawn_sh(cmd, Rc::new(OpenFile::Null), Rc::new(OpenFile::PipeW(w)))?;
        self.ins.push(Some(KIn { r: Rc::new(OpenFile::PipeR(r)), pid }));
        Ok(self.ins.len() as u32 - 1)
    }
    fn read_in_cmd(&mut self, h: u32) -> LocalBoxFuture<'_, Vec<u8>> {
        self.flush();
        let r = self.ins.get(h as usize).and_then(|s| s.as_ref()).map(|i| i.r.clone());
        Box::pin(async move {
            match r {
                Some(r) => self.ctx.k.read_fd(r, 65536).await.unwrap_or_default(),
                None => Vec::new(),
            }
        })
    }
    fn close_in_cmd(&mut self, h: u32) -> LocalBoxFuture<'_, i32> {
        let slot = self.ins.get_mut(h as usize).and_then(|s| s.take());
        Box::pin(async move {
            match slot {
                Some(KIn { r, pid }) => {
                    drop(r);
                    self.wait(pid).await
                }
                None => -1,
            }
        })
    }
    fn system(&mut self, cmd: &str) -> LocalBoxFuture<'_, i32> {
        self.flush();
        let pid = self.spawn_sh(cmd, self.ctx.stdin.clone(), self.ctx.stdout.clone());
        Box::pin(async move {
            match pid {
                Ok(pid) => self.wait(pid).await,
                Err(e) => {
                    self.stderr(format!("awk: sh: {}\n", e).as_bytes());
                    127
                }
            }
        })
    }
}

pub async fn awk_main(ctx: Ctx) -> i32 {
    let argv = ctx.argv.clone();
    let env: Vec<(String, String)> = ctx.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let mut io = KernelIo { ctx, buf: Vec::new(), outs: Vec::new(), ins: Vec::new() };
    let code = run_awk(&mut io, &argv, &env).await;
    io.flush();
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct MockIo {
        stdin: Vec<u8>,
        stdin_pos: usize,
        /// Endless "y\n" stdin (like `yes |`), counting chunks served.
        infinite: bool,
        chunks: usize,
        out: Vec<u8>,
        err: Vec<u8>,
        files: HashMap<String, Vec<u8>>,
        handles: Vec<(String, bool)>,
        pipes: HashMap<String, Vec<u8>>,
        cmd_out: Vec<Vec<u8>>,
        systems: Vec<String>,
    }

    impl AwkIo for MockIo {
        fn stdout(&mut self, b: &[u8]) {
            self.out.extend_from_slice(b);
        }
        fn stderr(&mut self, b: &[u8]) {
            self.err.extend_from_slice(b);
        }
        fn flush(&mut self) {}
        fn now(&self) -> f64 {
            1234.0
        }
        fn read_stdin(&mut self) -> LocalBoxFuture<'_, Vec<u8>> {
            let chunk = if self.infinite {
                self.chunks += 1;
                assert!(self.chunks < 1000, "awk did not stop reading");
                b"y\n".repeat(3)
            } else {
                // Small odd-sized chunks exercise record reassembly.
                let end = (self.stdin_pos + 5).min(self.stdin.len());
                let c = self.stdin[self.stdin_pos..end].to_vec();
                self.stdin_pos = end;
                c
            };
            Box::pin(async move { chunk })
        }
        fn read_file(&mut self, path: &str) -> Result<Vec<u8>, String> {
            self.files.get(path).cloned().ok_or_else(|| "No such file or directory".to_string())
        }
        fn open_out(&mut self, path: &str, append: bool) -> Result<u32, String> {
            let f = self.files.entry(path.to_string()).or_default();
            if !append {
                f.clear();
            }
            self.handles.push((path.to_string(), false));
            Ok(self.handles.len() as u32 - 1)
        }
        fn open_out_pipe(&mut self, cmd: &str) -> Result<u32, String> {
            self.handles.push((cmd.to_string(), true));
            Ok(self.handles.len() as u32 - 1)
        }
        fn write_out(&mut self, h: u32, b: &[u8]) {
            let (name, pipe) = self.handles[h as usize].clone();
            let m = if pipe { &mut self.pipes } else { &mut self.files };
            m.entry(name).or_default().extend_from_slice(b);
        }
        fn close_out(&mut self, _h: u32) -> LocalBoxFuture<'_, i32> {
            Box::pin(async { 0 })
        }
        fn open_in_cmd(&mut self, cmd: &str) -> Result<u32, String> {
            // Fake shell: `echo X` prints X; `seq N` prints 1..N.
            let out = if let Some(rest) = cmd.strip_prefix("echo ") {
                format!("{}\n", rest)
            } else if let Some(n) = cmd.strip_prefix("seq ") {
                (1..=n.trim().parse::<i32>().unwrap_or(0)).map(|i| format!("{}\n", i)).collect()
            } else {
                return Err("nope".into());
            };
            self.cmd_out.push(out.into_bytes());
            Ok(self.cmd_out.len() as u32 - 1)
        }
        fn read_in_cmd(&mut self, h: u32) -> LocalBoxFuture<'_, Vec<u8>> {
            let d = std::mem::take(&mut self.cmd_out[h as usize]);
            Box::pin(async move { d })
        }
        fn close_in_cmd(&mut self, _h: u32) -> LocalBoxFuture<'_, i32> {
            Box::pin(async { 0 })
        }
        fn system(&mut self, cmd: &str) -> LocalBoxFuture<'_, i32> {
            self.systems.push(cmd.to_string());
            let code = cmd.strip_prefix("exit ").and_then(|c| c.trim().parse().ok()).unwrap_or(0);
            if let Some(rest) = cmd.strip_prefix("echo ") {
                self.out.extend_from_slice(format!("{}\n", rest).as_bytes());
            }
            Box::pin(async move { code })
        }
    }

    fn run_io(io: &mut MockIo, args: &[&str]) -> i32 {
        let mut argv = vec!["awk".to_string()];
        argv.extend(args.iter().map(|s| s.to_string()));
        let env = vec![("HOME".to_string(), "/home/u".to_string())];
        futures::executor::block_on(run_awk(io, &argv, &env))
    }

    fn awk_full(args: &[&str], input: &str) -> (String, String, i32) {
        let mut io = MockIo { stdin: input.as_bytes().to_vec(), ..Default::default() };
        let code = run_io(&mut io, args);
        (String::from_utf8_lossy(&io.out).into_owned(), String::from_utf8_lossy(&io.err).into_owned(), code)
    }

    #[track_caller]
    fn check(args: &[&str], input: &str, want: &str) {
        let (out, err, code) = awk_full(args, input);
        assert_eq!(out, want, "args={:?} stderr={}", args, err);
        assert_eq!(code, 0, "args={:?} stderr={}", args, err);
    }

    #[track_caller]
    fn prog(p: &str, input: &str, want: &str) {
        check(&[p], input, want);
    }

    #[test]
    fn fields_and_splitting() {
        prog("{ print $2, $1 }", "a b c\n  d   e  \n", "b a\ne d\n");
        prog("{ print NF, $NF }", "a b c\n\nx\n", "3 c\n0 \n1 x\n");
        prog("{ print $(NF-1) }", "1 2 3\n", "2\n");
        check(&["-F:", "{ print $2 }"], "a:b:c\n", "b\n");
        check(&["-F", ":", "{ print $1 \"-\" $3 }"], "a:b:c\n", "a-c\n");
        check(&["-F", "\\t", "{ print $2 }"], "a b\tc d\n", "c d\n");
        check(&["-Ft", "{ print $2 }"], "a\tb\n", "b\n");
        check(&["-F", "[,;]+", "{ print $3 }"], "a,,b;c\n", "c\n");
        check(&["-F", "|", "{ print $2 }"], "a|b|c\n", "b\n");
        check(&["-F", ".", "{ print NF }"], "a.b.c\n", "3\n");
        prog("BEGIN { FS = \",\" } { print $2 }", "x,y\n", "y\n");
        prog("{ $2 = \"X\"; print; print NF }", "a b c\n", "a X c\n3\n");
        prog("BEGIN{OFS=\"-\"} { $5 = \"e\"; print }", "a b c\n", "a-b-c--e\n");
        prog("BEGIN{OFS=\":\"} { $1 = $1; print }", "a   b c\n", "a:b:c\n");
        prog("{ NF = 2; print }", "a b c d\n", "a b\n");
        prog("{ $0 = \"x y\"; print $2, NF }", "a\n", "y 2\n");
        prog("BEGIN { RS = \"\" } { print NR \": \" $1 \"/\" $NF }", "a b\nc\n\n\n\nd e\n", "1: a/c\n2: d/e\n");
        prog("BEGIN { RS = \";\" } { print }", "a;b;c", "a\nb\nc\n");
        prog("END { print NR }", "1\n2\n3", "3\n");
        prog("BEGIN { FS=\"\" } { print $3, NF }", "abcd\n", "c 4\n");
    }

    #[test]
    fn variables_and_assignments() {
        check(&["-v", "x=5", "BEGIN { print x * 2 }"], "", "10\n");
        check(&["-v", "s=a\\tb", "BEGIN { print s }"], "", "a\tb\n");
        check(&["-v", "OFS=-", "{ $1 = $1; print }"], "a b\n", "a-b\n");
        let mut io = MockIo::default();
        io.files.insert("f1".into(), b"one\n".to_vec());
        io.files.insert("f2".into(), b"two\nthree\n".to_vec());
        assert_eq!(run_io(&mut io, &["{ print FILENAME, FNR, NR, x }", "x=1", "f1", "x=2", "f2"]), 0);
        assert_eq!(String::from_utf8_lossy(&io.out), "f1 1 1 1\nf2 1 2 2\nf2 2 3 2\n");
        prog("BEGIN { print ARGC, ARGV[0] }", "", "1 awk\n");
        check(&["BEGIN { print ARGC, ARGV[1], ARGV[2] }", "a", "b"], "", "3 a b\n");
        prog("BEGIN { print ENVIRON[\"HOME\"] }", "", "/home/u\n");
        prog("BEGIN { print x + 0, \"[\" x \"]\", length(x) }", "", "0 [] 0\n");
        prog("BEGIN { if (!x) print \"unset\"; if (x == 0 && x == \"\") print \"both\" }", "", "unset\nboth\n");
        prog("BEGIN { x += 3; x *= 2; x -= 1; x /= 5; x ^= 2; x %= 3; print x }", "", "1\n");
        prog("BEGIN { a = b = 4; print a, b }", "", "4 4\n");
        prog("BEGIN { i = 5; print i++, i, ++i, i--, --i }", "", "5 6 7 7 5\n");
    }

    #[test]
    fn numbers_and_output_format() {
        prog("BEGIN { print 0.1 + 0.2 }", "", "0.3\n");
        prog("BEGIN { print 1e6 }", "", "1000000\n");
        prog("BEGIN { print 100000000 }", "", "100000000\n");
        prog("BEGIN { print 1/3 }", "", "0.333333\n");
        prog("BEGIN { print 2^10, 2**3, 2^3^2, -2^2 }", "", "1024 8 512 -4\n");
        prog("BEGIN { print 7 % 3, -7 % 3, 7 / 2 }", "", "1 -1 3.5\n");
        prog("BEGIN { print 1e300 * 10 }", "", "1e+301\n");
        prog("BEGIN { print 123456789012 }", "", "123456789012\n");
        prog("BEGIN { OFMT = \"%.2f\"; print 3.14159; x = 3.14159 \"\"; print x }", "", "3.14\n3.14159\n");
        prog("BEGIN { CONVFMT = \"%.2g\"; x = 3.14159 \"\"; print x }", "", "3.1\n");
        prog("BEGIN { print int(3.9), int(-3.9), int(\"42abc\") }", "", "3 -3 42\n");
        prog("BEGIN { print length(12345), length(0.5) }", "", "5 3\n");
        prog("BEGIN { print 1 \" \" 2, 1 2 }", "", "1 2 12\n");
        prog("BEGIN { print sqrt(16), exp(0), log(1), sin(0), cos(0), atan2(0, -1) }", "", "4 1 0 0 1 3.14159\n");
        prog("BEGIN { print .5 + 1, 0x10 }", "", "1.5 16\n");
        prog("BEGIN { print -0.000001 }", "", "-1e-06\n");
    }

    #[test]
    fn comparisons() {
        prog("{ print ($1 < $2) }", "10 9\n", "0\n");
        prog("{ print ($1 < $2) }", "abc abd\n", "1\n");
        prog("BEGIN { print (\"10\" < \"9\"), (10 < 9) }", "", "1 0\n");
        prog("{ print ($1 == 1), ($1 == \"1.0\") }", "1.0\n", "1 1\n");
        prog("BEGIN { x = \"1.0\"; print (x == 1) }", "", "0\n");
        prog("$1 > 5", "3\n7\n10\nabc\n", "7\n10\nabc\n");
        prog("{ print ($1 == $2) }", " +1  1e0\n", "1\n");
        prog("BEGIN { print (\"a\" != \"b\") (2 >= 2) (2 <= 1) }", "", "110\n");
    }

    #[test]
    fn arrays() {
        prog("{ c[$1]++ } END { for (k in c) print k, c[k] }", "a\nb\na\nc\na\n", "a 3\nb 1\nc 1\n");
        prog(
            "BEGIN { a[1]; if (1 in a) print \"yes\"; if (!(2 in a)) print \"no\"; print length(a) }",
            "",
            "yes\nno\n1\n",
        );
        prog("BEGIN { a[1,2] = 3; for (k in a) { split(k, p, SUBSEP); print p[1], p[2] }; if ((1,2) in a) print \"in\" }", "", "1 2\nin\n");
        prog("BEGIN { a[1]; a[2]; a[3]; delete a[2]; print length(a); delete a; print length(a) }", "", "2\n0\n");
        prog("BEGIN { n = split(\"a:b:c\", arr, \":\"); print n, arr[1], arr[3] }", "", "3 a c\n");
        prog("BEGIN { n = split(\"  a b  \", arr); print n, arr[1] arr[2] }", "", "2 ab\n");
        prog("BEGIN { n = split(\"a1b22c\", arr, /[0-9]+/); print n, arr[3] }", "", "3 c\n");
        prog("BEGIN { n = split(\"\", arr); print n, length(arr) }", "", "0 0\n");
        prog("BEGIN { a[\"x\"] = 1; for (k in a) delete a[k]; print length(a) }", "", "0\n");
        prog("BEGIN { a[01] = \"n\"; print a[1], a[\"1\"] }", "", "n n\n");
    }

    #[test]
    fn printf_formats() {
        prog("BEGIN { printf \"%d %i %5d|%-5d|%05d\\n\", 42.9, -3, 7, 7, 42 }", "", "42 -3     7|7    |00042\n");
        prog("BEGIN { printf \"%o %x %X %#x %#o %u\\n\", 8, 255, 255, 255, 8, 3 }", "", "10 ff FF 0xff 010 3\n");
        prog("BEGIN { printf \"%c%c%c\\n\", 65, \"bcd\", 0x43 }", "", "AbC\n");
        prog(
            "BEGIN { printf \"[%s] [%10s] [%-10s] [%.2s]\\n\", \"hi\", \"hi\", \"hi\", \"hello\" }",
            "",
            "[hi] [        hi] [hi        ] [he]\n",
        );
        prog("BEGIN { printf \"%e %E %.2e\\n\", 12345.678, 0.00012, 0 }", "", "1.234568e+04 1.200000E-04 0.00e+00\n");
        prog(
            "BEGIN { printf \"%f %.2f %8.3f %-8.1f| %+.1f\\n\", 3.14159, 2.005, 3.14159, 2.5, 2 }",
            "",
            "3.141590 2.00    3.142 2.5     | +2.0\n",
        );
        prog(
            "BEGIN { printf \"%g %g %g %g %G\\n\", 100000, 1000000, 0.0001, 0.00001, 1e-10 }",
            "",
            "100000 1e+06 0.0001 1e-05 1E-10\n",
        );
        prog("BEGIN { printf \"%*d|%-*d|%.*f\\n\", 5, 1, 4, 2, 2, 3.14159 }", "", "    1|2   |3.14\n");
        prog("BEGIN { printf \"100%%\\n\" }", "", "100%\n");
        prog("BEGIN { printf(\"%s-%s\\n\", \"a\", \"b\") }", "", "a-b\n");
        prog("BEGIN { printf \"%s %s %d\\n\", \"only\" }", "", "only  0\n");
        prog("BEGIN { x = sprintf(\"%03d:%s\", 5, \"z\"); print x }", "", "005:z\n");
        prog("BEGIN { printf \"%5.1f%%\\n\", 45.678 }", "", " 45.7%\n");
        prog("BEGIN { printf \"%.3d|% d\\n\", 7, 5 }", "", "007| 5\n");
    }

    #[test]
    fn string_functions() {
        prog("{ sub(/o/, \"0\"); print }", "foo boo\n", "f0o boo\n");
        prog("{ n = gsub(/o/, \"0\"); print n, $0 }", "foo boo\n", "4 f00 b00\n");
        prog("{ gsub(/[a-z]+/, \"<&>\"); print }", "ab 12 cd\n", "<ab> 12 <cd>\n");
        prog("{ gsub(/b/, \"\\\\&\"); print }", "abc\n", "a&c\n");
        prog("{ gsub(/x*/, \"-\"); print }", "abc\n", "-a-b-c-\n");
        prog("{ gsub(/b*/, \"-\"); print }", "abc\n", "-a-c-\n");
        prog("{ sub(/^/, \">\"); print }", "abc\n", ">abc\n");
        prog("{ gsub(/a/, \"b\", $2); print; print $2 }", "aa aa\n", "aa bb\nbb\n");
        prog("BEGIN { s = \"hello\"; gsub(/l/, \"L\", s); print s }", "", "heLLo\n");
        prog("BEGIN { print substr(\"hello\", 2, 3), substr(\"hello\", 3), substr(\"hello\", 0, 2), substr(\"hello\", -1), substr(\"hello\", 10) \"|\" }", "", "ell llo h hello |\n");
        prog("BEGIN { print substr(\"hello\", 1.5, 2) }", "", "el\n");
        prog("BEGIN { print index(\"hello\", \"ll\"), index(\"hello\", \"z\") }", "", "3 0\n");
        prog("BEGIN { print length(\"héllo\"), substr(\"héllo\", 2, 2), index(\"héllo\", \"l\") }", "", "5 él 3\n");
        prog("BEGIN { print match(\"foobar\", /o+/), RSTART, RLENGTH }", "", "2 2 2\n");
        prog("BEGIN { print match(\"foobar\", /z/), RSTART, RLENGTH }", "", "0 0 -1\n");
        prog("BEGIN { match(\"key=val\", /(.*)=(.*)/, m); print m[1], m[2] }", "", "key val\n");
        prog("BEGIN { print toupper(\"abC1\"), tolower(\"ABc\") }", "", "ABC1 abc\n");
        prog("{ print length() , length }", "abcd\n", "4 4\n");
        prog(
            "BEGIN { s = \"a.b.c\"; gsub(\".\", \"x\", s); print s; t = \"a.b\"; gsub(/\\./, \"-\", t); print t }",
            "",
            "xxxxx\na-b\n",
        );
        prog("BEGIN { s = \"a.b\"; gsub(\"\\\\.\", \"-\", s); print s }", "", "a-b\n");
    }

    #[test]
    fn regex_features() {
        prog("/^a/", "abc\nbcd\nax\n", "abc\nax\n");
        prog("!/a/", "abc\nbcd\n", "bcd\n");
        prog("$2 ~ /^[0-9]+$/ { print $1 }", "x 12\ny 1a\n", "x\n");
        prog("$0 !~ \"b\"", "abc\nxyz\n", "xyz\n");
        prog("/[[:digit:]]+/ { print \"d\" } /[[:space:]]/ { print \"s\" }", "a1\nb c\n", "d\ns\n");
        prog("/a|b/ && !/c/", "a\nbc\nd\nb\n", "a\nb\n");
        prog("/x{2}/", "x\nxx\n", "xx\n");
        prog("/a\\/b/", "a/b\nab\n", "a/b\n");
        prog("/[/]/", "a/b\nab\n", "a/b\n");
        prog("/a.c/", "abc\na\nc\n", "abc\n");
        prog("/\\$/", "a$\nb\n", "a$\n");
        prog("/[]a]/", "]\nb\n", "]\n");
        prog("/^[^#]/", "#c\nx\n", "x\n");
        prog("BEGIN { r = \"^[a-c]+$\"; print (\"abc\" ~ r), (\"abd\" ~ r) }", "", "1 0\n");
        prog("/+/", "a+b\nc\n", "a+b\n");
        prog("{ print /b/ ? \"y\" : \"n\" }", "abc\nx\n", "y\nn\n");
    }

    #[test]
    fn control_flow() {
        prog("BEGIN { for (i = 0; i < 3; i++) printf \"%d \", i; print \"\" }", "", "0 1 2 \n");
        prog("BEGIN { i = 0; while (i < 3) { i++; if (i == 2) continue; print i } }", "", "1\n3\n");
        prog("BEGIN { i = 0; do { print i; i++ } while (i < 2) }", "", "0\n1\n");
        prog("BEGIN { do print \"once\"; while (0) }", "", "once\n");
        prog("BEGIN { for (;;) { if (++n > 3) break }; print n }", "", "4\n");
        prog("BEGIN { if (1) print \"a\"; else print \"b\" }", "", "a\n");
        prog("BEGIN { if (0) print \"a\"\n else\n print \"b\" }", "", "b\n");
        prog("BEGIN { if (0) { print \"a\" } else if (1) { print \"c\" } else { print \"d\" } }", "", "c\n");
        prog("NR == 2 { next } { print }", "a\nb\nc\n", "a\nc\n");
        prog("{ print; exit } END { print \"end\" }", "a\nb\n", "a\nend\n");
        let (_, _, code) = awk_full(&["BEGIN { exit 3 } END { print \"end\" }"], "");
        assert_eq!(code, 3);
        let (out, _, code) = awk_full(&["{ exit 4 } END { print \"e\"; exit }"], "x\n");
        assert_eq!((out.as_str(), code), ("e\n", 4));
        let (out, _, code) = awk_full(&["END { print \"a\"; exit 1; print \"b\" }"], "x\n");
        assert_eq!((out.as_str(), code), ("a\n", 1));
        prog("BEGIN { while (i < 3) i++\n print i }", "", "3\n");
        prog("BEGIN { x = 1 ? \"t\" : \"f\"; y = 0 ? \"t\" : 1 ? \"m\" : \"f\"; print x, y }", "", "t m\n");
        prog("BEGIN { print 1 && 0, 1 || 0, !1, !\"\", !\"a\" }", "", "0 1 0 1 0\n");
        prog("BEGIN { a = 1; a && b = 2; print b }", "", "2\n");
    }

    #[test]
    fn nextfile_and_files() {
        let mut io = MockIo::default();
        io.files.insert("a".into(), b"1\n2\n".to_vec());
        io.files.insert("b".into(), b"3\n4\n".to_vec());
        run_io(&mut io, &["FNR == 2 { nextfile } { print FILENAME, $0 }", "a", "b"]);
        assert_eq!(String::from_utf8_lossy(&io.out), "a 1\nb 3\n");

        let mut io = MockIo::default();
        let code = run_io(&mut io, &["{ print }", "missing"]);
        assert_eq!(code, 2);
        assert!(String::from_utf8_lossy(&io.err).contains("cannot open \"missing\""));

        let mut io = MockIo { stdin: b"from stdin\n".to_vec(), ..Default::default() };
        io.files.insert("a".into(), b"file\n".to_vec());
        run_io(&mut io, &["{ print }", "a", "-"]);
        assert_eq!(String::from_utf8_lossy(&io.out), "file\nfrom stdin\n");
    }

    #[test]
    fn ranges() {
        prog("/start/,/end/", "a\nstart\nb\nend\nc\nstart\nd\n", "start\nb\nend\nstart\nd\n");
        prog("NR==2,NR==3 { print NR }", "a\nb\nc\nd\n", "2\n3\n");
        prog("/x/,/x/", "a\nx\nb\nx\n", "x\nx\n");
    }

    #[test]
    fn functions() {
        prog("function fib(n) { return n < 2 ? n : fib(n-1) + fib(n-2) } BEGIN { print fib(15) }", "", "610\n");
        prog(
            "function fact(n) { if (n <= 1) return 1; return n * fact(n - 1) }\nBEGIN { print fact(10) }",
            "",
            "3628800\n",
        );
        prog("function f(a) { a[\"k\"] = 1 } BEGIN { f(arr); print arr[\"k\"] }", "", "1\n");
        prog("function g(a) { a[1] = 5 } function f(a) { g(a) } BEGIN { f(x); print x[1] }", "", "5\n");
        prog("function f(s) { s = \"changed\" } BEGIN { v = \"orig\"; f(v); print v }", "", "orig\n");
        prog("function f(a,   i, n) { n = 0; for (i in a) n++; return n } BEGIN { z[1]; z[2]; print f(z) }", "", "2\n");
        prog("function f(x,  tmp) { tmp[1] = x; return tmp[1] * 2 } BEGIN { print f(2), f(3) }", "", "4 6\n");
        prog("function noret() { x = 1 } BEGIN { v = noret(); print \"[\" v \"]\", x }", "", "[] 1\n");
        prog("function p(x) { print x; next } { p($1); print \"no\" }", "a\nb\n", "a\nb\n");
        prog("function e() { exit 0 } BEGIN { e(); print \"no\" }", "", "");
        prog("func add(a, b) {\n  return a + b\n}\nBEGIN { print add(2, 3) }", "", "5\n");
        prog("function len(a) { return length(a) } BEGIN { q[1]; q[2]; print len(q) }", "", "2\n");
        prog("function f(a) { split(\"x y\", a) } BEGIN { f(r); print r[2] }", "", "y\n");
    }

    #[test]
    fn getline_forms() {
        prog("NR == 1 { getline; print \"got\", $0, NR } END { print NR }", "a\nb\nc\n", "got b 2\n3\n");
        prog("{ getline line; print $0 \"+\" line }", "a\nb\nc\nd\n", "a+b\nc+d\n");
        prog("BEGIN { while ((getline l) > 0) n++; print n }", "x\ny\n", "2\n");
        prog("BEGIN { r = getline; print r, $0; r = getline; print r }", "only\n", "1 only\n0\n");
        let mut io = MockIo::default();
        io.files.insert("data".into(), b"l1\nl2\n".to_vec());
        run_io(&mut io, &["BEGIN { while ((getline line < \"data\") > 0) print \"[\" line \"]\"; close(\"data\"); getline < \"data\"; print $0, NR; print (getline x < \"nofile\") }"]);
        assert_eq!(String::from_utf8_lossy(&io.out), "[l1]\n[l2]\nl1 0\n-1\n");
        prog(
            "BEGIN { \"echo hi there\" | getline; print $2; \"echo x\" | getline v; print v, NR }",
            "",
            "there\nx 2\n",
        );
        prog("BEGIN { while ((\"seq 3\" | getline n) > 0) s += n; print s }", "", "6\n");
        prog("BEGIN { cmd = \"seq \" 2; while (cmd | getline) print \"r\" $0; print close(cmd) }", "", "r1\nr2\n0\n");
    }

    #[test]
    fn output_redirection() {
        let mut io = MockIo::default();
        run_io(&mut io, &["{ print $1 > \"out\"; print $2 >> \"app\" } END { close(\"out\"); while ((getline l < \"out\") > 0) print \"r\", l }", ]);
        let mut io2 = MockIo { stdin: b"a b\nc d\n".to_vec(), ..Default::default() };
        io2.files.insert("app".into(), b"old\n".to_vec());
        run_io(&mut io2, &["{ print $1 > \"out\"; print $2 >> \"app\" } END { close(\"out\"); while ((getline l < \"out\") > 0) print \"r\", l }"]);
        assert_eq!(io2.files["out"], b"a\nc\n");
        assert_eq!(io2.files["app"], b"old\nb\nd\n");
        assert_eq!(String::from_utf8_lossy(&io2.out), "r a\nr c\n");
        drop(io);

        let mut io = MockIo { stdin: b"b\na\n".to_vec(), ..Default::default() };
        run_io(
            &mut io,
            &["{ print | \"sort\" } END { printf \"%s!\", \"x\" | \"sort\"; print \"done\" > \"/dev/stderr\" }"],
        );
        assert_eq!(io.pipes["sort"], b"b\na\nx!");
        assert_eq!(String::from_utf8_lossy(&io.err), "done\n");

        let mut io = MockIo::default();
        run_io(&mut io, &["BEGIN { print \"a\", \"b\" > \"f\" \".txt\"; print(1, 2) > \"g\"; print (1)(2) > \"h\" }"]);
        assert_eq!(io.files["f.txt"], b"a b\n");
        assert_eq!(io.files["g"], b"1 2\n");
        assert_eq!(io.files["h"], b"12\n");

        prog("BEGIN { print (2 > 1) }", "", "1\n");
        let mut io = MockIo::default();
        let code = run_io(&mut io, &["BEGIN { r = system(\"echo hi\"); print r; print system(\"exit 3\") }"]);
        assert_eq!(code, 0);
        assert_eq!(String::from_utf8_lossy(&io.out), "hi\n0\n3\n");
    }

    #[test]
    fn grammar_ambiguities() {
        prog("BEGIN { a = 6; b = 2; print a / b / 1 }", "", "3\n");
        prog("{ print $1/$2 }", "6 3\n", "2\n");
        prog("BEGIN { x = 4; x /= 2; print x }", "", "2\n");
        prog("$0 ~ /=/", "a=b\nc\n", "a=b\n");
        prog("BEGIN { print length(\"ab\") / 2 }", "", "1\n");
        prog("BEGIN { print 1 \" \" -1 }", "", "1-1\n");
        prog("BEGIN { x = \"a\" \"b\" 1 + 2 \"c\"; print x }", "", "ab3c\n");
        prog("BEGIN { print 2 \" \" 3 * 4 }", "", "2 12\n");
        prog(
            "BEGIN { a[\"x\"]; for (k in a) print k; for (i = 0; (i in a) == 0 && i < 1; i++) print \"loop\" }",
            "",
            "x\nloop\n",
        );
        prog("{ $2++; print }", "a 1\n", "a 2\n");
        prog("{ i = 1; print $i++, i }", "5 6\n", "5 1\n");
        prog("{ print $NF-1 }", "3 9\n", "8\n");
        prog("BEGIN { s = \"x\"; print s \"\" ++n, n }", "", "x1 1\n");
        prog("BEGIN { print !0 + 1 }", "", "2\n");
        prog("BEGIN { print 10 % 3 * 2, 2 * 3 ^ 2 }", "", "2 18\n");
        prog("BEGIN { print 1 < 2 }", "", "1\n");
        prog("BEGIN { print (1 < 2) (3 > 4) }", "", "10\n");
        prog("BEGIN { x = 1; x = x == 1; print x }", "", "1\n");
        prog("BEGIN { print \"a\" > \"/dev/stdout\" }", "", "a\n");
        prog("BEGIN { printf \"%s\\n\", \"a\" \"b\" }", "", "ab\n");
        prog("{ print ($1 \"\") + 1, -$1, - -$1 }", "5\n", "6 -5 5\n");
        prog("BEGIN { print 2^-1 }", "", "0.5\n");
        prog("# comment\nBEGIN { # inner\n  x = 1 + \\\n 2; print x # trailing\n}\n", "", "3\n");
        assert_eq!(awk_full(&["BEGIN { x = 1 +\n 2; print x }"], "").2, 2);
        prog("BEGIN { if (1 &&\n 1) print \"ok\"; y = (1,\n2) in a; print y }", "", "ok\n0\n");
        prog("BEGIN{print 1;print 2}END{print 3}", "", "1\n2\n3\n");
        prog("BEGIN {\n  n = split(\"a b\", arr)\n  for (i = 1; i <= n; i++)\n    print arr[i]\n}", "", "a\nb\n");
        prog("BEGIN { getline line < \"/nonexistent\"; print \"ok\" }", "", "ok\n");
        prog("{ print } { print \"2:\" $0 }", "x\n", "x\n2:x\n");
        prog("1", "a\nb\n", "a\nb\n");
        prog("NR % 2", "a\nb\nc\n", "a\nc\n");
        prog("END { print $0 }", "a\nlast\n", "last\n");
        prog("BEGIN { $0 = \"a b\"; $3 = \"c\"; print NF \":\" $0 }", "", "3:a b c\n");
        prog("BEGIN { x[1] = 1; delete x[1]; print length(x) }; END { }", "", "0\n");
    }

    #[test]
    fn rand_srand() {
        prog("BEGIN { srand(1); a = rand(); srand(1); b = rand(); print (a == b), (a >= 0 && a < 1) }", "", "1 1\n");
        prog("BEGIN { print srand(5), srand() }", "", "0 5\n");
    }

    #[test]
    fn syntax_and_runtime_errors() {
        for p in [
            "BEGIN { print ( }",
            "{ x = }",
            "BEGIN { if }",
            "/abc",
            "BEGIN { \"abc }",
            "{ print $1 ) }",
            "BEGIN { f(1) }",
        ] {
            let (out, err, code) = awk_full(&[p], "");
            assert_eq!(code, 2, "{}", p);
            assert!(err.starts_with("awk: "), "{}: {}", p, err);
            assert!(out.is_empty());
        }
        let (_, err, code) = awk_full(&["BEGIN { print ( }"], "");
        assert!(err.contains("syntax error"), "{}", err);
        assert_eq!(code, 2);
        let (_, err, code) = awk_full(&["BEGIN { print 1 / 0 }"], "");
        assert!(err.contains("division by zero"), "{}", err);
        assert_eq!(code, 2);
        let (_, err, code) = awk_full(&[], "");
        assert!(err.contains("usage"));
        assert_eq!(code, 2);
        let (_, _, code) = awk_full(&["-x", "1"], "");
        assert_eq!(code, 2);
    }

    #[test]
    fn progfile_and_dashdash() {
        let mut io = MockIo { stdin: b"a b\n".to_vec(), ..Default::default() };
        io.files.insert("p.awk".into(), b"{ print $2 }".to_vec());
        assert_eq!(run_io(&mut io, &["-f", "p.awk"]), 0);
        assert_eq!(String::from_utf8_lossy(&io.out), "b\n");
        check(&["--", "{ print $1 }"], "x y\n", "x\n");
    }

    #[test]
    fn streaming_stdin_stops_on_exit() {
        let mut io = MockIo { infinite: true, ..Default::default() };
        assert_eq!(run_io(&mut io, &["NR==3 { print NR, $0; exit }"]), 0);
        assert_eq!(String::from_utf8_lossy(&io.out), "3 y\n");
        assert!(io.chunks <= 2);
    }

    #[test]
    fn number_helpers() {
        assert_eq!(looks_numeric(" 12 "), Some(12.0));
        assert_eq!(looks_numeric("1e3"), Some(1000.0));
        assert_eq!(looks_numeric("+.5"), Some(0.5));
        assert_eq!(looks_numeric("12a"), None);
        assert_eq!(looks_numeric(""), None);
        assert_eq!(looks_numeric("."), None);
        assert_eq!(looks_numeric("inf"), None);
        assert_eq!(strtod("3.5xyz"), (3.5, 3));
        assert_eq!(num_to_str(0.1 + 0.2, "%.6g"), "0.3");
        assert_eq!(num_to_str(-3.0, "%.6g"), "-3");
        assert_eq!(fmt_g(123456789.0, 6, false, false), "1.23457e+08");
        assert_eq!(fmt_g(0.5, 6, false, false), "0.5");
        assert!(compile_regex("[[:alpha:]_][[:alnum:]_]*").unwrap().is_match("_x1"));
        assert!(compile_regex("a{2,}").unwrap().is_match("aa"));
        assert!(compile_regex("{").unwrap().is_match("{"));
        assert!(compile_regex("a\\.b").unwrap().is_match("a.b"));
        assert!(!compile_regex("a\\.b").unwrap().is_match("axb"));
        assert!(compile_regex("[a\\]]").unwrap().is_match("]"));
    }

    /// End-to-end through the real kernel + shell: pipes, `sh -c` children, files.
    mod e2e {
        use crate::kernel::host::{FetchRequest, FetchResponse, Host};
        use crate::kernel::{Kernel, Pid};
        use futures::executor::LocalPool;
        use futures::future::LocalBoxFuture;
        use futures::task::LocalSpawnExt;
        use serde_json::Value;
        use std::cell::{Cell, RefCell};
        use std::collections::HashMap;
        use std::rc::Rc;

        struct TestHost {
            spawner: futures::executor::LocalSpawner,
            out: RefCell<HashMap<u32, Vec<u8>>>,
            now: Cell<f64>,
        }

        impl Host for TestHost {
            fn spawn_worker(&self, _pid: Pid, _init: Value) {}
            fn terminate_worker(&self, _pid: Pid) {}
            fn post(&self, _pid: Pid, _chan: u32, _msg: Value, _bin: Option<Vec<u8>>) {}
            fn complete_syscall(&self, _pid: Pid, _chan: u32, _resp: Vec<u8>) {}
            fn output(&self, sink: u32, data: &[u8]) {
                self.out.borrow_mut().entry(sink).or_default().extend_from_slice(data);
            }
            fn event(&self, _name: &str, _data: Value) {}
            fn http_head(&self, _req: u32, _status: u16, _headers: Vec<(String, String)>) {}
            fn http_chunk(&self, _req: u32, _data: &[u8]) {}
            fn http_end(&self, _req: u32, _error: Option<String>) {}
            fn sock_data(&self, _sock: u32, _data: &[u8]) {}
            fn sock_closed(&self, _sock: u32) {}
            fn fetch(&self, _req: FetchRequest) -> LocalBoxFuture<'static, Result<FetchResponse, String>> {
                Box::pin(async { Err("offline".to_string()) })
            }
            fn sleep(&self, ms: f64) -> LocalBoxFuture<'static, ()> {
                self.now.set(self.now.get() + ms);
                Box::pin(async {})
            }
            fn spawn_local(&self, fut: LocalBoxFuture<'static, ()>) {
                self.spawner.spawn_local(fut).unwrap();
            }
            fn now(&self) -> f64 {
                1_700_000_000_000.0 + self.now.get()
            }
        }

        fn sh(script: &str) -> (String, i32, Kernel) {
            let mut pool = LocalPool::new();
            let host =
                Rc::new(TestHost { spawner: pool.spawner(), out: RefCell::new(HashMap::new()), now: Cell::new(0.0) });
            let k = Kernel::new(host.clone(), "project");
            let pid = k.api_spawn("sh", vec!["-c".into(), script.into()], None, None, None, 7).unwrap();
            pool.run_until_stalled();
            let code = k.exit_cell(pid).and_then(|c| c.code()).expect("process did not exit");
            let out =
                String::from_utf8_lossy(host.out.borrow().get(&7).map(|v| v.as_slice()).unwrap_or(&[])).to_string();
            (out, code, k)
        }

        #[test]
        fn kernel_end_to_end() {
            let (out, code, _) = sh("printf 'b 2\\na 1\\nc 3\\n' | awk '{ s += $2; print $1 | \"sort\" } END { close(\"sort\"); print \"sum\", s }'");
            assert_eq!((out.as_str(), code), ("a\nb\nc\nsum 6\n", 0));

            let (out, code, k) = sh("echo 'x y' > in.txt; awk '{ print $2 > \"o.txt\" }' in.txt; cat o.txt; awk 'BEGIN { \"echo hi\" | getline v; print v; system(\"echo sys\"); exit 3 }'");
            assert_eq!((out.as_str(), code), ("y\nhi\nsys\n", 3));
            assert_eq!(k.vfs().read_to_string("/home/project/o.txt").unwrap(), "y\n");

            let (out, code, _) = sh("yes | awk 'NR==3 { print NR; exit }'");
            assert_eq!((out.as_str(), code), ("3\n", 0));

            let (out, _, _) = sh("awk 'BEGIN { print (' 2>&1; echo \"status $?\"");
            assert!(out.starts_with("awk: syntax error"), "{}", out);
            assert!(out.ends_with("status 2\n"), "{}", out);
        }
    }

    #[test]
    fn perf_and_edges() {
        let input: String = (0..200_000).map(|i| format!("{} k{} v\n", i, i % 100)).collect();
        let t = std::time::Instant::now();
        let mut io = MockIo { stdin: input.into_bytes(), ..Default::default() };
        let code = run_io(&mut io, &["{ s += $1; c[$2]++ } END { print s, length(c) }"]);
        assert_eq!((String::from_utf8_lossy(&io.out).as_ref(), code), ("19999900000 100\n", 0));
        assert!(t.elapsed().as_secs() < 30);

        prog("BEGIN { f = \"x\"; getline l < f \".txt\"; print \"ok\" }", "", "ok\n");
        prog("function f(v) { return v + 1 } BEGIN { print f(u), u \"|\" }", "", "1 |\n");
        prog("BEGIN { printf \"%s\", \"\" } END { printf \"%d-%s\\n\", NR, $1 }", "a b\n", "1-a\n");
        prog("{ $3 = \"\"; print NF }", "a b c d\n", "4\n");
        prog("BEGIN { x[\"a\"] = 1; f(x) } function f(arr, k) { for (k in arr) print k, arr[k] }", "", "a 1\n");
        prog("BEGIN { while (\"echo a b\" | getline > 0) print $2 }", "", "b\n");
        prog("BEGIN { print length(\"x\" \"yz\") }", "", "3\n");
        prog("{ print; getline; print \"after\" }", "1\n", "1\nafter\n");
        prog("BEGIN { s = sprintf(\"%c\", 256); print length(s) }", "", "1\n");
        prog("BEGIN { print substr(\"abc\", 2, 1e10) }", "", "bc\n");
        prog("BEGIN { print index(\"abc\", \"\") }", "", "0\n");
    }
}
