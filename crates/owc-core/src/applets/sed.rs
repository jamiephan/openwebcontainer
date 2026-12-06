//! `sed` — stream editor (POSIX + common GNU extensions).
//!
//! Supports addresses (`N`, `$`, `/re/`, `\%re%`, `first~step`, `addr,+N`, `addr,~N`, `0,/re/`, `!`),
//! commands `{}` `=` `a` `i` `c` `d` `D` `e`(no-op) `F` `g` `G` `h` `H` `l` `n` `N` `p` `P` `q` `Q`
//! `r` `R` `s` `t` `T` `b` `:` `w` `W` `x` `y` `z` `#`, `s` flags `g p N i I m M w e`,
//! case conversion `\U \L \u \l \E` in replacements, and options `-n -e -f -E/-r -i[SUF] -s -z`.

use super::{bre_to_ere, ere_fixup};
use crate::kernel::Ctx;
use regex_lite::Regex;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

#[derive(Clone, Debug)]
enum Addr {
    Line(usize),
    Last,
    Re(Option<Rc<Regex>>),
    Step(usize, usize),
    Plus(usize),
    Mult(usize),
}

#[derive(Debug)]
enum Kind {
    Block(usize), // index of matching `}`
    EndBlock,
    Eq,
    Append(String),
    Insert(String),
    Change(String),
    Delete,
    DeleteFirst,
    Exec,
    FileName,
    Get,
    GetAppend,
    Hold,
    HoldAppend,
    List(Option<usize>),
    Next,
    NextAppend,
    Print,
    PrintFirst,
    Quit(i32),
    QuitSilent(i32),
    ReadFile(String),
    ReadLine(String),
    Subst(Box<Subst>),
    Branch(String),
    BranchIf(String),
    BranchUnless(String),
    Label(String),
    Write(String),
    WriteFirst(String),
    Exchange,
    Translate(Vec<char>, Vec<char>),
    Zap,
}

#[derive(Debug)]
struct Subst {
    re: Option<Rc<Regex>>,
    repl: Vec<ReplPart>,
    global: bool,
    nth: usize,
    print: usize,
    write: Option<String>,
}

#[derive(Debug, Clone)]
enum ReplPart {
    Lit(String),
    Group(usize),
    Case(char), // U L u l E
}

struct Cmd {
    a1: Option<Addr>,
    a2: Option<Addr>,
    neg: bool,
    kind: Kind,
    // range state
    active: bool,
    end_line: usize,
}

struct Parser<'a> {
    s: Vec<char>,
    i: usize,
    ere: bool,
    last_re: &'a mut Option<Rc<Regex>>,
}

fn compile(src: &str, ere: bool, flags: &str) -> Result<Rc<Regex>, String> {
    let body = if ere { ere_fixup(src) } else { bre_to_ere(src) };
    let pre = format!("(?s{}){}", flags, body);
    Regex::new(&pre).map(Rc::new).map_err(|e| format!("-e expression: invalid regex '{}': {}", src, e))
}

impl Parser<'_> {
    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }
    fn bump(&mut self) -> Option<char> {
        let c = self.peek();
        self.i += 1;
        c
    }
    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(' ' | '\t')) {
            self.i += 1;
        }
    }
    fn skip_ws_nl(&mut self) {
        while matches!(self.peek(), Some(' ' | '\t' | '\n' | ';')) {
            self.i += 1;
        }
    }
    fn num(&mut self) -> Option<usize> {
        let st = self.i;
        while self.peek().map(|c| c.is_ascii_digit()).unwrap_or(false) {
            self.i += 1;
        }
        if st == self.i {
            return None;
        }
        self.s[st..self.i].iter().collect::<String>().parse().ok()
    }
    /// Read up to an unescaped `delim`; `\delim` becomes `delim`, `\n` becomes a newline.
    fn delimited(&mut self, delim: char, is_regex: bool) -> Result<String, String> {
        let mut out = String::new();
        let mut in_br = false;
        loop {
            let Some(c) = self.bump() else { return Err(format!("unterminated `{}'", delim)) };
            if is_regex && in_br {
                if c == ']' && !out.ends_with('[') && !out.ends_with("[^") {
                    in_br = false;
                }
                out.push(c);
                continue;
            }
            if c == '\\' {
                match self.bump() {
                    Some(n) if n == delim => out.push(n),
                    Some('n') if is_regex => out.push_str("\\n"),
                    Some('n') => out.push('\n'),
                    Some('\n') => out.push('\n'),
                    Some(n) => {
                        out.push('\\');
                        out.push(n);
                    }
                    None => return Err("trailing backslash".into()),
                }
                continue;
            }
            if c == delim {
                return Ok(out);
            }
            if is_regex && c == '[' {
                in_br = true;
                out.push(c);
                if self.peek() == Some('^') {
                    out.push(self.bump().unwrap());
                }
                if self.peek() == Some(']') {
                    out.push(self.bump().unwrap());
                }
                continue;
            }
            if c == '\n' && !is_regex {
                out.push(c);
                continue;
            }
            out.push(c);
        }
    }
    fn regex(&mut self, delim: char) -> Result<Option<Rc<Regex>>, String> {
        let src = self.delimited(delim, true)?;
        let mut flags = String::new();
        while let Some(c @ ('I' | 'M')) = self.peek() {
            flags.push(if c == 'I' { 'i' } else { 'm' });
            self.i += 1;
        }
        if src.is_empty() {
            return Ok(None);
        }
        let re = compile(&src, self.ere, &flags)?;
        *self.last_re = Some(re.clone());
        Ok(Some(re))
    }
    fn addr(&mut self) -> Result<Option<Addr>, String> {
        match self.peek() {
            Some('$') => {
                self.i += 1;
                Ok(Some(Addr::Last))
            }
            Some('/') => {
                self.i += 1;
                Ok(Some(Addr::Re(self.regex('/')?)))
            }
            Some('\\') => {
                self.i += 1;
                let d = self.bump().ok_or("unexpected end")?;
                Ok(Some(Addr::Re(self.regex(d)?)))
            }
            Some(c) if c.is_ascii_digit() => {
                let n = self.num().unwrap();
                if self.peek() == Some('~') {
                    self.i += 1;
                    let step = self.num().unwrap_or(0);
                    return Ok(Some(Addr::Step(n, step)));
                }
                Ok(Some(Addr::Line(n)))
            }
            _ => Ok(None),
        }
    }
    /// Text argument of a/i/c: GNU one-liner (`a foo`) or POSIX (`a\` newline `text\` ...).
    fn text(&mut self) -> String {
        self.skip_ws();
        if self.peek() == Some('\\') {
            self.i += 1;
            if self.peek() == Some('\n') {
                self.i += 1;
            }
        }
        let mut out = String::new();
        while let Some(c) = self.bump() {
            match c {
                '\\' => match self.bump() {
                    Some('\n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('n') => out.push('\n'),
                    Some(n) => out.push(n),
                    None => {}
                },
                '\n' => break,
                c => out.push(c),
            }
        }
        out
    }
    fn rest_of_line(&mut self, stop_semicolon: bool) -> String {
        self.skip_ws();
        let mut out = String::new();
        while let Some(c) = self.peek() {
            if c == '\n' || (stop_semicolon && (c == ';' || c == '}')) {
                break;
            }
            out.push(c);
            self.i += 1;
        }
        if !stop_semicolon {
            // filenames extend to end of line
        }
        out.trim_end().to_string()
    }
    fn end_cmd(&mut self) -> Result<(), String> {
        self.skip_ws();
        match self.peek() {
            None | Some('\n' | ';') => {
                self.i += 1;
                Ok(())
            }
            Some('}') | Some('#') => Ok(()),
            Some(c) => Err(format!("-e expression #1, char {}: extra characters after command ('{}')", self.i + 1, c)),
        }
    }
    fn replacement(&mut self, delim: char) -> Result<Vec<ReplPart>, String> {
        let mut parts = Vec::new();
        let mut lit = String::new();
        loop {
            let Some(c) = self.bump() else { return Err("unterminated `s' command".into()) };
            if c == delim {
                break;
            }
            match c {
                '&' => {
                    if !lit.is_empty() {
                        parts.push(ReplPart::Lit(std::mem::take(&mut lit)));
                    }
                    parts.push(ReplPart::Group(0));
                }
                '\\' => match self.bump() {
                    Some(d) if d.is_ascii_digit() => {
                        if !lit.is_empty() {
                            parts.push(ReplPart::Lit(std::mem::take(&mut lit)));
                        }
                        parts.push(ReplPart::Group(d.to_digit(10).unwrap() as usize));
                    }
                    Some(k @ ('U' | 'L' | 'u' | 'l' | 'E')) => {
                        if !lit.is_empty() {
                            parts.push(ReplPart::Lit(std::mem::take(&mut lit)));
                        }
                        parts.push(ReplPart::Case(k));
                    }
                    Some('n') => lit.push('\n'),
                    Some('t') => lit.push('\t'),
                    Some('r') => lit.push('\r'),
                    Some('\n') => lit.push('\n'),
                    Some(o) => lit.push(o),
                    None => return Err("unterminated `s' command".into()),
                },
                c => lit.push(c),
            }
        }
        if !lit.is_empty() {
            parts.push(ReplPart::Lit(lit));
        }
        Ok(parts)
    }
    fn parse(&mut self) -> Result<Vec<Cmd>, String> {
        let mut cmds: Vec<Cmd> = Vec::new();
        let mut stack: Vec<usize> = Vec::new();
        loop {
            self.skip_ws_nl();
            let Some(_) = self.peek() else { break };
            if self.peek() == Some('#') {
                while !matches!(self.peek(), None | Some('\n')) {
                    self.i += 1;
                }
                continue;
            }
            let a1 = self.addr()?;
            let mut a2 = None;
            if a1.is_some() {
                self.skip_ws();
                if self.peek() == Some(',') {
                    self.i += 1;
                    self.skip_ws();
                    a2 = match self.peek() {
                        Some('+') => {
                            self.i += 1;
                            Some(Addr::Plus(self.num().unwrap_or(0)))
                        }
                        Some('~') => {
                            self.i += 1;
                            Some(Addr::Mult(self.num().unwrap_or(0)))
                        }
                        _ => Some(self.addr()?.ok_or("unexpected `,'")?),
                    };
                }
            }
            self.skip_ws();
            let mut neg = false;
            while self.peek() == Some('!') {
                neg = true;
                self.i += 1;
                self.skip_ws();
            }
            let c = self.bump().ok_or("missing command")?;
            let kind = match c {
                '{' => {
                    stack.push(cmds.len());
                    Kind::Block(0)
                }
                '}' => {
                    let open = stack.pop().ok_or("unexpected `}'")?;
                    let idx = cmds.len();
                    if let Kind::Block(e) = &mut cmds[open].kind {
                        *e = idx;
                    }
                    let _ = self.end_cmd();
                    cmds.push(Cmd { a1, a2, neg, kind: Kind::EndBlock, active: false, end_line: 0 });
                    continue;
                }
                '=' => Kind::Eq,
                'a' => Kind::Append(self.text()),
                'i' => Kind::Insert(self.text()),
                'c' => Kind::Change(self.text()),
                'd' => Kind::Delete,
                'D' => Kind::DeleteFirst,
                'e' => {
                    self.rest_of_line(false);
                    Kind::Exec
                }
                'F' => Kind::FileName,
                'g' => Kind::Get,
                'G' => Kind::GetAppend,
                'h' => Kind::Hold,
                'H' => Kind::HoldAppend,
                'l' => {
                    self.skip_ws();
                    Kind::List(self.num())
                }
                'n' => Kind::Next,
                'N' => Kind::NextAppend,
                'p' => Kind::Print,
                'P' => Kind::PrintFirst,
                'q' | 'Q' => {
                    self.skip_ws();
                    let code = self.num().unwrap_or(0) as i32;
                    if c == 'q' {
                        Kind::Quit(code)
                    } else {
                        Kind::QuitSilent(code)
                    }
                }
                'r' => Kind::ReadFile(self.rest_of_line(false)),
                'R' => Kind::ReadLine(self.rest_of_line(false)),
                'w' => Kind::Write(self.rest_of_line(false)),
                'W' => Kind::WriteFirst(self.rest_of_line(false)),
                'b' => Kind::Branch(self.rest_of_line(true)),
                't' => Kind::BranchIf(self.rest_of_line(true)),
                'T' => Kind::BranchUnless(self.rest_of_line(true)),
                ':' => {
                    if a1.is_some() {
                        return Err(": doesn't want any addresses".into());
                    }
                    let l = self.rest_of_line(true);
                    if l.is_empty() {
                        return Err("\":\" lacks a label".into());
                    }
                    cmds.push(Cmd { a1, a2, neg, kind: Kind::Label(l), active: false, end_line: 0 });
                    let _ = self.end_cmd();
                    continue;
                }
                'x' => Kind::Exchange,
                'z' => Kind::Zap,
                'y' => {
                    let d = self.bump().ok_or("unterminated `y' command")?;
                    let a: Vec<char> = self.delimited(d, false)?.chars().collect();
                    let b: Vec<char> = self.delimited(d, false)?.chars().collect();
                    let unesc = |v: Vec<char>| -> Vec<char> {
                        let s: String = v.into_iter().collect();
                        s.replace("\\\\", "\\").chars().collect()
                    };
                    let (a, b) = (unesc(a), unesc(b));
                    if a.len() != b.len() {
                        return Err("strings for `y' command are different lengths".into());
                    }
                    Kind::Translate(a, b)
                }
                's' => {
                    let d = self.bump().ok_or("unterminated `s' command")?;
                    let src = self.delimited(d, true)?;
                    let repl = self.replacement(d)?;
                    let mut sub = Subst { re: None, repl, global: false, nth: 1, print: 0, write: None };
                    let mut flags = String::new();
                    loop {
                        match self.peek() {
                            Some('g') => sub.global = true,
                            Some('p') => sub.print += 1,
                            Some('i' | 'I') => flags.push('i'),
                            Some('m' | 'M') => flags.push('m'),
                            Some('e') => {}
                            Some(c) if c.is_ascii_digit() => {
                                sub.nth = self.num().unwrap_or(1).max(1);
                                continue;
                            }
                            Some('w') => {
                                self.i += 1;
                                sub.write = Some(self.rest_of_line(false));
                                break;
                            }
                            _ => break,
                        }
                        self.i += 1;
                    }
                    if !src.is_empty() {
                        let re = compile(&src, self.ere, &flags)?;
                        *self.last_re = Some(re.clone());
                        sub.re = Some(re);
                    }
                    Kind::Subst(Box::new(sub))
                }
                other => return Err(format!("-e expression #1, char {}: unknown command: `{}'", self.i, other)),
            };
            let needs_end = !matches!(
                kind,
                Kind::Append(_)
                    | Kind::Insert(_)
                    | Kind::Change(_)
                    | Kind::ReadFile(_)
                    | Kind::ReadLine(_)
                    | Kind::Write(_)
                    | Kind::WriteFirst(_)
                    | Kind::Block(_)
                    | Kind::Exec
            );
            cmds.push(Cmd { a1, a2, neg, kind, active: false, end_line: 0 });
            if needs_end {
                self.end_cmd()?;
            }
        }
        if !stack.is_empty() {
            return Err("unmatched `{'".into());
        }
        Ok(cmds)
    }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

enum Source {
    Stdin,
    File(String, String), // (display name, absolute path)
}

struct Input {
    sources: VecDeque<Source>,
    buf: VecDeque<(String, bool)>, // (line, had newline)
    partial: Vec<u8>,
    reading_stdin: bool,
    stdin_done: bool,
    sep: u8,
    name: String,
    next_name: VecDeque<String>,
}

impl Input {
    /// Make sure at least one line is buffered (or all sources are exhausted).
    async fn fill(&mut self, ctx: &Ctx) {
        while self.buf.is_empty() {
            if self.reading_stdin {
                if self.stdin_done {
                    self.reading_stdin = false;
                    continue;
                }
                let chunk = ctx.read(65536).await;
                if chunk.is_empty() {
                    self.stdin_done = true;
                    if !self.partial.is_empty() {
                        let l = String::from_utf8_lossy(&std::mem::take(&mut self.partial)).into_owned();
                        self.buf.push_back((l, false));
                        self.next_name.push_back("-".into());
                    }
                    continue;
                }
                self.partial.extend(chunk);
                while let Some(p) = self.partial.iter().position(|b| *b == self.sep) {
                    let line: Vec<u8> = self.partial.drain(..=p).collect();
                    self.buf.push_back((String::from_utf8_lossy(&line[..line.len() - 1]).into_owned(), true));
                    self.next_name.push_back("-".into());
                }
                continue;
            }
            let Some(src) = self.sources.pop_front() else { return };
            match src {
                Source::Stdin => self.reading_stdin = true,
                Source::File(name, abs) => {
                    let data = ctx.k.vfs().read_file(&abs).map(|d| d.to_vec());
                    match data {
                        Ok(d) => {
                            let s = String::from_utf8_lossy(&d).into_owned();
                            let mut parts: Vec<&str> = s.split(self.sep as char).collect();
                            let had_last_nl = parts.last() == Some(&"");
                            if had_last_nl {
                                parts.pop();
                            }
                            let n = parts.len();
                            for (i, p) in parts.into_iter().enumerate() {
                                self.buf.push_back((p.to_string(), i + 1 < n || had_last_nl));
                                self.next_name.push_back(name.clone());
                            }
                        }
                        Err(e) => {
                            ctx.err(&format!("sed: can't read {}: {}\n", name, super::errno_msg(e)));
                        }
                    }
                }
            }
        }
    }
    async fn next(&mut self, ctx: &Ctx) -> Option<(String, bool)> {
        self.fill(ctx).await;
        let l = self.buf.pop_front()?;
        if let Some(n) = self.next_name.pop_front() {
            self.name = n;
        }
        Some(l)
    }
    async fn is_last(&mut self, ctx: &Ctx) -> bool {
        self.fill(ctx).await;
        self.buf.is_empty()
    }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

struct Exec<'a> {
    ctx: &'a Ctx,
    cmds: Vec<Cmd>,
    labels: HashMap<String, usize>,
    quiet: bool,
    last_re: Option<Rc<Regex>>,
    line_no: usize,
    out: Vec<u8>,
    to_stdout: bool,
    wfiles: HashMap<String, Vec<u8>>,
    rfiles: HashMap<String, VecDeque<String>>,
    sep: char,
}

enum Flow {
    EndCycle { print: bool },
    Restart,
    Quit { print: bool, code: i32 },
}

fn list_line(s: &str, width: usize) -> String {
    let mut out = String::new();
    let mut col = 0;
    let mut push = |piece: &str, out: &mut String| {
        if width > 1 && col + piece.len() > width - 1 {
            out.push_str("\\\n");
            col = 0;
        }
        out.push_str(piece);
        col += piece.len();
    };
    for b in s.bytes() {
        let piece = match b {
            b'\\' => "\\\\".to_string(),
            7 => "\\a".into(),
            8 => "\\b".into(),
            12 => "\\f".into(),
            b'\n' => "\\n".into(),
            b'\r' => "\\r".into(),
            b'\t' => "\\t".into(),
            11 => "\\v".into(),
            0x20..=0x7e => (b as char).to_string(),
            _ => format!("\\{:03o}", b),
        };
        push(&piece, &mut out);
    }
    out.push_str("$\n");
    out
}

fn apply_case(s: &str, mode: Option<char>, one: &mut Option<char>) -> String {
    let mut out = String::new();
    for c in s.chars() {
        let c2: String = match one.take() {
            Some('u') => c.to_uppercase().collect(),
            Some('l') => c.to_lowercase().collect(),
            _ => match mode {
                Some('U') => c.to_uppercase().collect(),
                Some('L') => c.to_lowercase().collect(),
                _ => c.to_string(),
            },
        };
        out.push_str(&c2);
    }
    out
}

fn expand_repl(parts: &[ReplPart], caps: &regex_lite::Captures) -> String {
    let mut out = String::new();
    let mut mode: Option<char> = None;
    let mut one: Option<char> = None;
    for p in parts {
        match p {
            ReplPart::Lit(s) => out.push_str(&apply_case(s, mode, &mut one)),
            ReplPart::Group(g) => {
                let s = caps.get(*g).map(|m| m.as_str()).unwrap_or("");
                out.push_str(&apply_case(s, mode, &mut one));
            }
            ReplPart::Case('E') => {
                mode = None;
                one = None;
            }
            ReplPart::Case(c @ ('U' | 'L')) => {
                mode = Some(*c);
                one = None;
            }
            ReplPart::Case(c) => one = Some(*c),
        }
    }
    out
}

impl Exec<'_> {
    fn emit(&mut self, s: &str) {
        self.out.extend_from_slice(s.as_bytes());
    }
    fn write_to(&mut self, file: &str, s: &str) {
        match file {
            "/dev/stdout" => {
                if self.to_stdout {
                    self.out.extend_from_slice(s.as_bytes());
                } else {
                    self.ctx.out(s);
                }
            }
            "/dev/stderr" => self.ctx.err(s),
            f => self.wfiles.entry(f.to_string()).or_default().extend_from_slice(s.as_bytes()),
        }
    }
    fn flush_out(&mut self) {
        if self.to_stdout && !self.out.is_empty() {
            self.ctx.out_bytes(&self.out);
            self.out.clear();
        }
    }
    fn re_for(&self, re: &Option<Rc<Regex>>) -> Result<Rc<Regex>, String> {
        match re {
            Some(r) => Ok(r.clone()),
            None => self.last_re.clone().ok_or_else(|| "no previous regular expression".to_string()),
        }
    }
    fn match_addr(&mut self, a: &Addr, ps: &str, last: bool) -> Result<bool, String> {
        Ok(match a {
            Addr::Line(n) => self.line_no == *n,
            Addr::Last => last,
            Addr::Re(re) => {
                let r = self.re_for(re)?;
                self.last_re = Some(r.clone());
                r.is_match(ps)
            }
            Addr::Step(first, step) => {
                if *step == 0 {
                    self.line_no == *first
                } else {
                    self.line_no >= *first && (self.line_no - first).is_multiple_of(*step)
                }
            }
            Addr::Plus(_) | Addr::Mult(_) => false,
        })
    }
    fn selected(&mut self, idx: usize, ps: &str, last: bool) -> Result<bool, String> {
        let (a1, a2) = (self.cmds[idx].a1.clone(), self.cmds[idx].a2.clone());
        let hit = match (a1, a2) {
            (None, _) => true,
            (Some(a), None) => self.match_addr(&a, ps, last)?,
            (Some(a1), Some(a2)) => {
                let ln = self.line_no;
                if self.cmds[idx].active {
                    let end = match &a2 {
                        Addr::Line(n) => {
                            if ln >= *n {
                                // line number reached or already passed: the range ends here
                                self.cmds[idx].active = false;
                                true
                            } else {
                                false
                            }
                        }
                        Addr::Plus(_) | Addr::Mult(_) => ln >= self.cmds[idx].end_line,
                        other => self.match_addr(other, ps, last)?,
                    };
                    if end {
                        self.cmds[idx].active = false;
                    }
                    true
                } else {
                    let start = match &a1 {
                        Addr::Line(0) => ln == 1,
                        a => self.match_addr(a, ps, last)?,
                    };
                    if start {
                        let zero_start = matches!(a1, Addr::Line(0));
                        let single = match &a2 {
                            Addr::Line(n) => *n <= ln,
                            Addr::Plus(n) => {
                                self.cmds[idx].end_line = ln + n;
                                *n == 0
                            }
                            Addr::Mult(n) => {
                                let end = if *n == 0 { ln } else { ln.div_ceil(*n) * n };
                                self.cmds[idx].end_line = end;
                                end <= ln
                            }
                            other if zero_start => self.match_addr(other, ps, last)?,
                            Addr::Last => last,
                            _ => false,
                        };
                        self.cmds[idx].active = !single;
                    }
                    start
                }
            }
        };
        Ok(hit != self.cmds[idx].neg)
    }

    /// Run one cycle; `ps`/`hs` are pattern/hold space. Returns the flow outcome.
    async fn cycle(
        &mut self,
        input: &mut Input,
        ps: &mut String,
        hs: &mut String,
        ps_nl: &mut bool,
        append_q: &mut Vec<String>,
    ) -> Result<Flow, String> {
        let mut pc = 0;
        let mut tflag = false;
        while pc < self.cmds.len() {
            let last = input.is_last(self.ctx).await;
            if matches!(self.cmds[pc].kind, Kind::EndBlock | Kind::Label(_)) {
                pc += 1;
                continue;
            }
            if !self.selected(pc, ps, last)? {
                if let Kind::Block(end) = self.cmds[pc].kind {
                    pc = end + 1;
                } else {
                    pc += 1;
                }
                continue;
            }
            let sep = self.sep;
            match &self.cmds[pc].kind {
                Kind::Block(_) | Kind::EndBlock | Kind::Label(_) | Kind::Exec => {}
                Kind::Eq => {
                    let s = format!("{}\n", self.line_no);
                    self.emit(&s);
                }
                Kind::Append(t) => append_q.push(format!("{}\n", t)),
                Kind::Insert(t) => {
                    let s = format!("{}\n", t);
                    self.emit(&s);
                }
                Kind::Change(t) => {
                    let t = t.clone();
                    // with a range, print the text only at the range end
                    if self.cmds[pc].a2.is_none() || !self.cmds[pc].active || self.cmds[pc].neg {
                        self.emit(&format!("{}\n", t));
                    }
                    return Ok(Flow::EndCycle { print: false });
                }
                Kind::Delete => return Ok(Flow::EndCycle { print: false }),
                Kind::DeleteFirst => match ps.find('\n') {
                    Some(i) => {
                        ps.drain(..=i);
                        return Ok(Flow::Restart);
                    }
                    None => return Ok(Flow::EndCycle { print: false }),
                },
                Kind::FileName => {
                    let s = format!("{}\n", input.name);
                    self.emit(&s);
                }
                Kind::Get => *ps = hs.clone(),
                Kind::GetAppend => {
                    ps.push('\n');
                    ps.push_str(hs);
                }
                Kind::Hold => *hs = ps.clone(),
                Kind::HoldAppend => {
                    hs.push('\n');
                    hs.push_str(ps);
                }
                Kind::List(w) => {
                    let s = list_line(ps, w.unwrap_or(70));
                    self.emit(&s);
                }
                Kind::Next => {
                    if input.is_last(self.ctx).await {
                        return Ok(Flow::Quit { print: true, code: 0 });
                    }
                    if !self.quiet {
                        let s = format!("{}{}", ps, sep);
                        self.emit(&s);
                    }
                    self.flush_appends(append_q);
                    let (l, nl) = input.next(self.ctx).await.unwrap();
                    self.line_no += 1;
                    *ps = l;
                    *ps_nl = nl;
                }
                Kind::NextAppend => {
                    if input.is_last(self.ctx).await {
                        return Ok(Flow::Quit { print: true, code: 0 });
                    }
                    self.flush_appends(append_q);
                    let (l, nl) = input.next(self.ctx).await.unwrap();
                    self.line_no += 1;
                    ps.push('\n');
                    ps.push_str(&l);
                    *ps_nl = nl;
                }
                Kind::Print => {
                    let s = format!("{}{}", ps, sep);
                    self.emit(&s);
                }
                Kind::PrintFirst => {
                    let s = format!("{}{}", ps.split('\n').next().unwrap_or(""), sep);
                    self.emit(&s);
                }
                Kind::Quit(c) => return Ok(Flow::Quit { print: true, code: *c }),
                Kind::QuitSilent(c) => return Ok(Flow::Quit { print: false, code: *c }),
                Kind::ReadFile(f) => {
                    let data = if f == "/dev/stdin" {
                        Some(String::from_utf8_lossy(&self.ctx.read_all().await).into_owned())
                    } else {
                        self.ctx.k.vfs().read_to_string(&self.ctx.abs(f)).ok()
                    };
                    if let Some(mut d) = data {
                        if !d.is_empty() && !d.ends_with('\n') {
                            d.push('\n');
                        }
                        append_q.push(d);
                    }
                }
                Kind::ReadLine(f) => {
                    let f = f.clone();
                    if !self.rfiles.contains_key(&f) {
                        let d = self.ctx.k.vfs().read_to_string(&self.ctx.abs(&f)).unwrap_or_default();
                        self.rfiles.insert(f.clone(), d.lines().map(String::from).collect());
                    }
                    if let Some(l) = self.rfiles.get_mut(&f).and_then(|q| q.pop_front()) {
                        append_q.push(format!("{}\n", l));
                    }
                }
                Kind::Write(f) => {
                    let (f, s) = (f.clone(), format!("{}\n", ps));
                    self.write_to(&f, &s);
                }
                Kind::WriteFirst(f) => {
                    let (f, s) = (f.clone(), format!("{}\n", ps.split('\n').next().unwrap_or("")));
                    self.write_to(&f, &s);
                }
                Kind::Exchange => std::mem::swap(ps, hs),
                Kind::Zap => ps.clear(),
                Kind::Translate(a, b) => {
                    *ps = ps.chars().map(|c| a.iter().position(|x| *x == c).map(|i| b[i]).unwrap_or(c)).collect();
                }
                Kind::Branch(l) | Kind::BranchIf(l) | Kind::BranchUnless(l) => {
                    let take = match &self.cmds[pc].kind {
                        Kind::Branch(_) => true,
                        Kind::BranchIf(_) => std::mem::take(&mut tflag),
                        _ => !std::mem::take(&mut tflag),
                    };
                    if take {
                        if l.is_empty() {
                            return Ok(Flow::EndCycle { print: true });
                        }
                        pc = *self.labels.get(l).ok_or_else(|| format!("can't find label for jump to `{}'", l))?;
                        continue;
                    }
                }
                Kind::Subst(sub) => {
                    let re = self.re_for(&sub.re)?;
                    let mut result = String::new();
                    let mut last_end = 0;
                    let mut count = 0;
                    let mut did = false;
                    for caps in re.captures_iter(ps) {
                        let m = caps.get(0).unwrap();
                        count += 1;
                        if count < sub.nth {
                            continue;
                        }
                        result.push_str(&ps[last_end..m.start()]);
                        result.push_str(&expand_repl(&sub.repl, &caps));
                        last_end = m.end();
                        did = true;
                        if !sub.global {
                            break;
                        }
                    }
                    self.last_re = Some(re);
                    if did {
                        result.push_str(&ps[last_end..]);
                        *ps = result;
                        tflag = true;
                        let (np, w) = (sub.print, sub.write.clone());
                        for _ in 0..np {
                            let s = format!("{}{}", ps, sep);
                            self.emit(&s);
                        }
                        if let Some(f) = w {
                            let s = format!("{}\n", ps);
                            self.write_to(&f, &s);
                        }
                    }
                }
            }
            pc += 1;
        }
        Ok(Flow::EndCycle { print: true })
    }

    fn flush_appends(&mut self, q: &mut Vec<String>) {
        for s in q.drain(..) {
            self.out.extend_from_slice(s.as_bytes());
        }
    }

    /// Process an input stream to completion. Returns Some(exit code) if `q`/`Q` was hit.
    async fn run(&mut self, input: &mut Input) -> Result<Option<i32>, String> {
        let mut hs = String::new();
        let mut ps = String::new();
        let mut ps_nl = true;
        let mut restart = false;
        loop {
            if !restart {
                let Some((l, nl)) = input.next(self.ctx).await else { break };
                self.line_no += 1;
                ps = l;
                ps_nl = nl;
            }
            restart = false;
            let mut append_q = Vec::new();
            let flow = self.cycle(input, &mut ps, &mut hs, &mut ps_nl, &mut append_q).await?;
            let term = if ps_nl { self.sep.to_string() } else { String::new() };
            match flow {
                Flow::EndCycle { print } => {
                    if print && !self.quiet {
                        let s = format!("{}{}", ps, term);
                        self.emit(&s);
                    }
                }
                Flow::Restart => {
                    if !self.quiet {
                        let s = format!("{}{}", ps, term);
                        self.emit(&s);
                    }
                    restart = !ps.is_empty() || ps_nl;
                    // GNU: if D leaves an empty pattern space, read a new line
                    if ps.is_empty() {
                        restart = false;
                    }
                }
                Flow::Quit { print, code } => {
                    if print && !self.quiet {
                        let s = format!("{}{}", ps, term);
                        self.emit(&s);
                    }
                    self.flush_appends(&mut append_q);
                    self.flush_out();
                    return Ok(Some(code));
                }
            }
            self.flush_appends(&mut append_q);
            self.flush_out();
        }
        Ok(None)
    }
}

pub async fn sed_main(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut quiet = false;
    let mut ere = false;
    let mut separate = false;
    let mut in_place: Option<String> = None;
    let mut zero = false;
    let mut scripts: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let mut i = 0;
    let mut no_more_opts = false;
    while i < args.len() {
        let a = &args[i];
        i += 1;
        if no_more_opts || !a.starts_with('-') || a == "-" {
            files.push(a.clone());
            continue;
        }
        if a == "--" {
            no_more_opts = true;
            continue;
        }
        if let Some(l) = a.strip_prefix("--") {
            let (k, v) = match l.split_once('=') {
                Some((k, v)) => (k, Some(v.to_string())),
                None => (l, None),
            };
            match k {
                "quiet" | "silent" => quiet = true,
                "regexp-extended" => ere = true,
                "separate" => separate = true,
                "null-data" => zero = true,
                "in-place" => in_place = Some(v.unwrap_or_default()),
                "expression" => {
                    let v = v.or_else(|| {
                        i += 1;
                        args.get(i - 1).cloned()
                    });
                    scripts.push(v.unwrap_or_default());
                }
                "file" => {
                    let v = v.or_else(|| {
                        i += 1;
                        args.get(i - 1).cloned()
                    });
                    match v.map(|f| ctx.k.vfs().read_to_string(&ctx.abs(&f)).map_err(|_| f)) {
                        Some(Ok(s)) => scripts.push(s.trim_end_matches('\n').to_string()),
                        Some(Err(f)) => {
                            ctx.err(&format!("sed: couldn't open file {}: No such file or directory\n", f));
                            return 1;
                        }
                        None => return 1,
                    }
                }
                "posix" | "debug" | "unbuffered" | "follow-symlinks" | "sandbox" => {}
                "help" => {
                    ctx.out("Usage: sed [-nErsz] [-i[SUFFIX]] [-e script]... [-f file]... [script] [file]...\n");
                    return 0;
                }
                "version" => {
                    ctx.out("sed (OpenWebContainer) 4.9\n");
                    return 0;
                }
                _ => {
                    ctx.err(&format!("sed: unknown option -- '{}'\n", k));
                    return 1;
                }
            }
            continue;
        }
        let cs: Vec<char> = a[1..].chars().collect();
        let mut j = 0;
        while j < cs.len() {
            match cs[j] {
                'n' => quiet = true,
                'E' | 'r' => ere = true,
                's' => separate = true,
                'z' => zero = true,
                'u' => {}
                'i' => {
                    in_place = Some(cs[j + 1..].iter().collect());
                    break;
                }
                'l' => {
                    if j + 1 == cs.len() {
                        i += 1;
                    }
                    break;
                }
                'e' | 'f' => {
                    let rest: String = cs[j + 1..].iter().collect();
                    let v = if !rest.is_empty() {
                        rest
                    } else {
                        i += 1;
                        match args.get(i - 1) {
                            Some(v) => v.clone(),
                            None => {
                                ctx.err(&format!("sed: option requires an argument -- '{}'\n", cs[j]));
                                return 1;
                            }
                        }
                    };
                    if cs[j] == 'e' {
                        scripts.push(v);
                    } else {
                        match ctx.k.vfs().read_to_string(&ctx.abs(&v)) {
                            Ok(s) => scripts.push(s.trim_end_matches('\n').to_string()),
                            Err(_) => {
                                ctx.err(&format!("sed: couldn't open file {}: No such file or directory\n", v));
                                return 1;
                            }
                        }
                    }
                    break;
                }
                c => {
                    ctx.err(&format!("sed: invalid option -- '{}'\n", c));
                    return 1;
                }
            }
            j += 1;
        }
    }
    if scripts.is_empty() {
        if files.is_empty() {
            ctx.err("Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n");
            return 1;
        }
        scripts.push(files.remove(0));
    }
    let script = scripts.join("\n");
    let mut last_re = None;
    let cmds = match (Parser { s: script.chars().collect(), i: 0, ere, last_re: &mut last_re }).parse() {
        Ok(c) => c,
        Err(e) => {
            ctx.err(&format!("sed: {}\n", e));
            return 1;
        }
    };
    let labels: HashMap<String, usize> = cmds
        .iter()
        .enumerate()
        .filter_map(|(i, c)| if let Kind::Label(l) = &c.kind { Some((l.clone(), i)) } else { None })
        .collect();
    for c in &cmds {
        if let Kind::Branch(l) | Kind::BranchIf(l) | Kind::BranchUnless(l) = &c.kind {
            if !l.is_empty() && !labels.contains_key(l) {
                ctx.err(&format!("sed: -e expression #1, char 0: can't find label for jump to `{}'\n", l));
                return 1;
            }
        }
    }
    let sep = if zero { '\0' } else { '\n' };
    let mut ex = Exec {
        ctx: &ctx,
        cmds,
        labels,
        quiet,
        last_re: None,
        line_no: 0,
        out: Vec::new(),
        to_stdout: in_place.is_none(),
        wfiles: HashMap::new(),
        rfiles: HashMap::new(),
        sep,
    };
    let new_input = |sources: Vec<Source>| Input {
        sources: sources.into(),
        buf: VecDeque::new(),
        partial: Vec::new(),
        reading_stdin: false,
        stdin_done: false,
        sep: sep as u8,
        name: "-".into(),
        next_name: VecDeque::new(),
    };
    let src_of = |f: &str| if f == "-" { Source::Stdin } else { Source::File(f.to_string(), ctx.abs(f)) };
    let mut status = 0;
    let result: Result<Option<i32>, String> = if let Some(suffix) = &in_place {
        if files.is_empty() {
            ctx.err("sed: no input files\n");
            return 1;
        }
        let mut r = Ok(None);
        for f in &files {
            let abs = ctx.abs(f);
            if !ctx.k.vfs().is_file(&abs) {
                ctx.err(&format!("sed: can't read {}: No such file or directory\n", f));
                status = 2;
                continue;
            }
            let mut input = new_input(vec![src_of(f)]);
            ex.line_no = 0;
            for c in ex.cmds.iter_mut() {
                c.active = false;
            }
            r = ex.run(&mut input).await;
            let out = std::mem::take(&mut ex.out);
            let wr = ctx.k.with_vfs(|v| {
                if !suffix.is_empty() {
                    let backup = if suffix.contains('*') {
                        let base = crate::path::basename(&abs);
                        crate::path::join(&crate::path::dirname(&abs), &suffix.replace('*', &base))
                    } else {
                        format!("{}{}", abs, suffix)
                    };
                    v.copy_file(&abs, &backup, false)?;
                }
                v.write_file(&abs, &out, crate::vfs::WriteOpts::overwrite())
            });
            if let Err(e) = wr {
                ctx.err(&format!("sed: couldn't edit {}: {}\n", f, super::errno_msg(e)));
                status = 4;
            }
            if !matches!(r, Ok(None)) {
                break;
            }
        }
        r
    } else if separate {
        let mut r = Ok(None);
        let fl = if files.is_empty() { vec!["-".to_string()] } else { files.clone() };
        for f in &fl {
            let mut input = new_input(vec![src_of(f)]);
            ex.line_no = 0;
            r = ex.run(&mut input).await;
            if !matches!(r, Ok(None)) {
                break;
            }
        }
        r
    } else {
        let srcs = if files.is_empty() { vec![Source::Stdin] } else { files.iter().map(|f| src_of(f)).collect() };
        for f in &files {
            if f != "-" && !ctx.k.vfs().is_file(&ctx.abs(f)) {
                status = 2;
            }
        }
        let mut input = new_input(srcs);
        ex.run(&mut input).await
    };
    ex.flush_out();
    for (f, data) in std::mem::take(&mut ex.wfiles) {
        let _ = ctx.k.with_vfs(|v| v.write_file(&ctx.abs(&f), &data, crate::vfs::WriteOpts::overwrite()));
    }
    match result {
        Ok(Some(code)) => code,
        Ok(None) => status,
        Err(e) => {
            ctx.err(&format!("sed: {}\n", e));
            4
        }
    }
}
