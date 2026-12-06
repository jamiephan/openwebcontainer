//! Parser for the `jsh` shell language (a practical POSIX sh subset).

use std::rc::Rc;

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    /// Unquoted literal text (may contain glob characters).
    Lit(String),
    /// Quoted literal text (single quotes, escapes, or literal parts of double quotes).
    Quoted(String),
    /// `$name` / `${name}`; `quoted` = inside double quotes.
    Var { name: String, quoted: bool },
    /// `${name<op>word}` with op in `:-`, `-`, `:=`, `=`, `:+`, `+`, `:?`, `?`, `#`, `##`, `%`, `%%`.
    VarOp { name: String, op: String, arg: Word, quoted: bool },
    /// `${#name}`
    Len(String),
    /// `$(...)` or backticks.
    Cmd { list: Rc<List>, quoted: bool },
    /// `$((...))`
    Arith { expr: String, quoted: bool },
    /// Leading `~` or `~user`.
    Tilde(String),
}

pub type Word = Vec<Part>;

#[derive(Debug, Clone, PartialEq)]
pub enum RedirKind {
    Out,
    Append,
    In,
    /// `n>&m`
    DupOut,
    /// `n<&m`
    DupIn,
    /// `&>file`
    OutErr,
    /// `&>>file`
    AppendErr,
    /// `<<< word`
    HereString,
    /// `<<EOF` (body captured at parse time; `expand` = delimiter unquoted)
    Heredoc {
        body: String,
        expand: bool,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Redir {
    pub fd: i32,
    pub kind: RedirKind,
    pub target: Word,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Simple {
    pub assigns: Vec<(String, Word)>,
    pub words: Vec<Word>,
    pub redirs: Vec<Redir>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Simple(Simple),
    Subshell(Rc<List>, Vec<Redir>),
    Group(Rc<List>, Vec<Redir>),
    If { branches: Vec<(List, List)>, else_: Option<List>, redirs: Vec<Redir> },
    While { cond: List, body: List, until: bool, redirs: Vec<Redir> },
    For { var: String, items: Option<Vec<Word>>, body: List, redirs: Vec<Redir> },
    Case { word: Word, arms: Vec<(Vec<Word>, List)>, redirs: Vec<Redir> },
    Func { name: String, body: Rc<Command> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Pipeline {
    pub negate: bool,
    pub cmds: Vec<Command>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum AndOrOp {
    And,
    Or,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AndOr {
    pub first: Pipeline,
    pub rest: Vec<(AndOrOp, Pipeline)>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct List {
    pub items: Vec<(AndOr, bool)>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParseError {
    /// Input ended in the middle of a construct (interactive shells ask for more).
    Incomplete(String),
    Syntax(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::Incomplete(s) => write!(f, "unexpected end of input: {}", s),
            ParseError::Syntax(s) => write!(f, "syntax error: {}", s),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(Word, String),
    Op(&'static str),
    Redir(Option<i32>, &'static str),
    Newline,
    Eof,
}

const RESERVED: &[&str] =
    &["if", "then", "elif", "else", "fi", "while", "until", "do", "done", "for", "in", "case", "esac", "{", "}", "!"];

pub struct Parser<'a> {
    src: &'a [u8],
    pos: usize,
    peeked: Option<Tok>,
    pending_heredocs: Vec<(String, bool, usize)>,
    heredoc_bodies: Vec<Option<String>>,
}

fn is_meta(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b';' | b'&' | b'|' | b'(' | b')' | b'<' | b'>')
}

fn is_name_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_'
}
fn is_name_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

pub fn parse(src: &str) -> Result<List, ParseError> {
    let mut p =
        Parser { src: src.as_bytes(), pos: 0, peeked: None, pending_heredocs: Vec::new(), heredoc_bodies: Vec::new() };
    let list = p.parse_list(&[])?;
    match p.peek()? {
        Tok::Eof => Ok(fill_heredocs(list, &p.heredoc_bodies)),
        Tok::Op(o) => Err(ParseError::Syntax(format!("unexpected `{}`", o))),
        Tok::Word(_, raw) => Err(ParseError::Syntax(format!("unexpected `{}`", raw))),
        t => Err(ParseError::Syntax(format!("unexpected {:?}", t))),
    }
}

// Heredoc bodies are read after the line containing `<<`, so redirections are created with a
// placeholder index and patched once the whole input is parsed.
fn fill_heredocs(list: List, bodies: &[Option<String>]) -> List {
    fn fix_redirs(rs: &mut [Redir], bodies: &[Option<String>]) {
        for r in rs.iter_mut() {
            if let RedirKind::Heredoc { body, .. } = &mut r.kind {
                if let Some(idx) = body.strip_prefix("\u{0}heredoc:").and_then(|s| s.parse::<usize>().ok()) {
                    *body = bodies.get(idx).cloned().flatten().unwrap_or_default();
                }
            }
        }
    }
    fn fix_cmd(c: &mut Command, b: &[Option<String>]) {
        match c {
            Command::Simple(s) => fix_redirs(&mut s.redirs, b),
            Command::Subshell(l, r) | Command::Group(l, r) => {
                let mut nl = (**l).clone();
                fix_list(&mut nl, b);
                *l = Rc::new(nl);
                fix_redirs(r, b);
            }
            Command::If { branches, else_, redirs } => {
                for (c, body) in branches.iter_mut() {
                    fix_list(c, b);
                    fix_list(body, b);
                }
                if let Some(e) = else_ {
                    fix_list(e, b);
                }
                fix_redirs(redirs, b);
            }
            Command::While { cond, body, redirs, .. } => {
                fix_list(cond, b);
                fix_list(body, b);
                fix_redirs(redirs, b);
            }
            Command::For { body, redirs, .. } => {
                fix_list(body, b);
                fix_redirs(redirs, b);
            }
            Command::Case { arms, redirs, .. } => {
                for (_, l) in arms.iter_mut() {
                    fix_list(l, b);
                }
                fix_redirs(redirs, b);
            }
            Command::Func { body, .. } => {
                let mut nb = (**body).clone();
                fix_cmd(&mut nb, b);
                *body = Rc::new(nb);
            }
        }
    }
    fn fix_list(l: &mut List, b: &[Option<String>]) {
        for (ao, _) in l.items.iter_mut() {
            for c in ao.first.cmds.iter_mut() {
                fix_cmd(c, b);
            }
            for (_, p) in ao.rest.iter_mut() {
                for c in p.cmds.iter_mut() {
                    fix_cmd(c, b);
                }
            }
        }
    }
    if bodies.is_empty() {
        return list;
    }
    let mut l = list;
    fix_list(&mut l, bodies);
    l
}

impl<'a> Parser<'a> {
    fn ch(&self) -> Option<u8> {
        self.src.get(self.pos).copied()
    }
    fn at(&self, off: usize) -> Option<u8> {
        self.src.get(self.pos + off).copied()
    }

    fn peek(&mut self) -> Result<Tok, ParseError> {
        if self.peeked.is_none() {
            let t = self.lex()?;
            self.peeked = Some(t);
        }
        Ok(self.peeked.clone().unwrap())
    }

    fn next(&mut self) -> Result<Tok, ParseError> {
        let t = self.peek()?;
        self.peeked = None;
        Ok(t)
    }

    fn skip_blank(&mut self) {
        loop {
            match self.ch() {
                Some(b' ') | Some(b'\t') | Some(b'\r') => self.pos += 1,
                Some(b'\\') if self.at(1) == Some(b'\n') => self.pos += 2,
                Some(b'#') => {
                    while let Some(c) = self.ch() {
                        if c == b'\n' {
                            break;
                        }
                        self.pos += 1;
                    }
                }
                _ => break,
            }
        }
    }

    fn read_heredoc_bodies(&mut self) -> Result<(), ParseError> {
        let pending = std::mem::take(&mut self.pending_heredocs);
        for (delim, strip_tabs, idx) in pending {
            let mut body = String::new();
            loop {
                if self.pos >= self.src.len() {
                    return Err(ParseError::Incomplete(format!("here-document delimited by `{}`", delim)));
                }
                let start = self.pos;
                while let Some(c) = self.ch() {
                    if c == b'\n' {
                        break;
                    }
                    self.pos += 1;
                }
                let line = String::from_utf8_lossy(&self.src[start..self.pos]).to_string();
                if self.ch() == Some(b'\n') {
                    self.pos += 1;
                }
                let line = if strip_tabs { line.trim_start_matches('\t').to_string() } else { line };
                if line == delim {
                    break;
                }
                body.push_str(&line);
                body.push('\n');
            }
            if self.heredoc_bodies.len() <= idx {
                self.heredoc_bodies.resize(idx + 1, None);
            }
            self.heredoc_bodies[idx] = Some(body);
        }
        Ok(())
    }

    fn lex(&mut self) -> Result<Tok, ParseError> {
        self.skip_blank();
        let Some(c) = self.ch() else { return Ok(Tok::Eof) };
        let two = |p: &Self| (p.ch(), p.at(1));
        match c {
            b'\n' => {
                self.pos += 1;
                if !self.pending_heredocs.is_empty() {
                    self.read_heredoc_bodies()?;
                }
                return Ok(Tok::Newline);
            }
            b';' => {
                self.pos += 1;
                if self.ch() == Some(b';') {
                    self.pos += 1;
                    return Ok(Tok::Op(";;"));
                }
                return Ok(Tok::Op(";"));
            }
            b'&' => {
                if two(self) == (Some(b'&'), Some(b'&')) {
                    self.pos += 2;
                    return Ok(Tok::Op("&&"));
                }
                if self.at(1) == Some(b'>') {
                    if self.at(2) == Some(b'>') {
                        self.pos += 3;
                        return Ok(Tok::Redir(None, "&>>"));
                    }
                    self.pos += 2;
                    return Ok(Tok::Redir(None, "&>"));
                }
                self.pos += 1;
                return Ok(Tok::Op("&"));
            }
            b'|' => {
                if self.at(1) == Some(b'|') {
                    self.pos += 2;
                    return Ok(Tok::Op("||"));
                }
                if self.at(1) == Some(b'&') {
                    self.pos += 2;
                    return Ok(Tok::Op("|&"));
                }
                self.pos += 1;
                return Ok(Tok::Op("|"));
            }
            b'(' => {
                self.pos += 1;
                return Ok(Tok::Op("("));
            }
            b')' => {
                self.pos += 1;
                return Ok(Tok::Op(")"));
            }
            b'<' | b'>' => return Ok(self.lex_redir(None)),
            _ => {}
        }
        // fd-prefixed redirection like 2> or 2>&1
        if c.is_ascii_digit() {
            let mut i = self.pos;
            while i < self.src.len() && self.src[i].is_ascii_digit() {
                i += 1;
            }
            if i < self.src.len() && (self.src[i] == b'<' || self.src[i] == b'>') {
                let fd: i32 = std::str::from_utf8(&self.src[self.pos..i]).unwrap().parse().unwrap_or(1);
                self.pos = i;
                return Ok(self.lex_redir(Some(fd)));
            }
        }
        let start = self.pos;
        let word = self.lex_word(false)?;
        let raw = String::from_utf8_lossy(&self.src[start..self.pos]).to_string();
        Ok(Tok::Word(word, raw))
    }

    fn lex_redir(&mut self, fd: Option<i32>) -> Tok {
        let c = self.ch().unwrap();
        self.pos += 1;
        let op = if c == b'>' {
            match self.ch() {
                Some(b'>') => {
                    self.pos += 1;
                    ">>"
                }
                Some(b'&') => {
                    self.pos += 1;
                    ">&"
                }
                Some(b'|') => {
                    self.pos += 1;
                    ">"
                }
                _ => ">",
            }
        } else {
            match self.ch() {
                Some(b'<') => {
                    self.pos += 1;
                    if self.ch() == Some(b'<') {
                        self.pos += 1;
                        "<<<"
                    } else if self.ch() == Some(b'-') {
                        self.pos += 1;
                        "<<-"
                    } else {
                        "<<"
                    }
                }
                Some(b'&') => {
                    self.pos += 1;
                    "<&"
                }
                _ => "<",
            }
        };
        Tok::Redir(fd, op)
    }

    /// Lex a word. If `in_dq`, we're inside double quotes (stop at `"`).
    fn lex_word(&mut self, in_dq: bool) -> Result<Word, ParseError> {
        let mut parts: Word = Vec::new();
        let mut lit = String::new();
        let mut lit_bytes: Vec<u8> = Vec::new();
        let flush = |parts: &mut Word, lit_bytes: &mut Vec<u8>, quoted: bool| {
            if !lit_bytes.is_empty() {
                let s = String::from_utf8_lossy(lit_bytes).to_string();
                lit_bytes.clear();
                if quoted {
                    parts.push(Part::Quoted(s));
                } else {
                    parts.push(Part::Lit(s));
                }
            }
        };
        let _ = &mut lit;
        // Tilde at word start
        if !in_dq && self.ch() == Some(b'~') {
            let mut i = self.pos + 1;
            while i < self.src.len() && (is_name_char(self.src[i]) || self.src[i] == b'-') {
                i += 1;
            }
            if i >= self.src.len() || self.src[i] == b'/' || is_meta(self.src[i]) || self.src[i] == b':' {
                let user = String::from_utf8_lossy(&self.src[self.pos + 1..i]).to_string();
                parts.push(Part::Tilde(user));
                self.pos = i;
            }
        }
        loop {
            let Some(c) = self.ch() else {
                if in_dq {
                    return Err(ParseError::Incomplete("unterminated double quote".into()));
                }
                break;
            };
            if in_dq {
                match c {
                    b'"' => break,
                    b'\\' => {
                        match self.at(1) {
                            Some(n @ (b'$' | b'`' | b'"' | b'\\')) => {
                                lit_bytes.push(n);
                                self.pos += 2;
                            }
                            Some(b'\n') => self.pos += 2,
                            Some(_) => {
                                lit_bytes.push(b'\\');
                                self.pos += 1;
                            }
                            None => return Err(ParseError::Incomplete("unterminated double quote".into())),
                        }
                        continue;
                    }
                    b'$' | b'`' => {
                        flush(&mut parts, &mut lit_bytes, true);
                        if let Some(p) = self.lex_dollar(true)? {
                            parts.push(p);
                        } else {
                            lit_bytes.push(b'$');
                        }
                        continue;
                    }
                    _ => {
                        lit_bytes.push(c);
                        self.pos += 1;
                        continue;
                    }
                }
            }
            if is_meta(c) {
                break;
            }
            match c {
                b'\'' => {
                    flush(&mut parts, &mut lit_bytes, false);
                    self.pos += 1;
                    let start = self.pos;
                    loop {
                        match self.ch() {
                            Some(b'\'') => break,
                            Some(_) => self.pos += 1,
                            None => return Err(ParseError::Incomplete("unterminated single quote".into())),
                        }
                    }
                    parts.push(Part::Quoted(String::from_utf8_lossy(&self.src[start..self.pos]).to_string()));
                    self.pos += 1;
                }
                b'"' => {
                    flush(&mut parts, &mut lit_bytes, false);
                    self.pos += 1;
                    let inner = self.lex_word(true)?;
                    if inner.is_empty() {
                        parts.push(Part::Quoted(String::new()));
                    }
                    parts.extend(inner);
                    self.pos += 1; // closing quote
                }
                b'\\' => {
                    flush(&mut parts, &mut lit_bytes, false);
                    match self.at(1) {
                        Some(b'\n') => self.pos += 2,
                        Some(n) => {
                            // keep multi-byte chars intact
                            let len = utf8_len(n);
                            let s = String::from_utf8_lossy(
                                &self.src[self.pos + 1..(self.pos + 1 + len).min(self.src.len())],
                            )
                            .to_string();
                            parts.push(Part::Quoted(s));
                            self.pos += 1 + len;
                        }
                        None => {
                            self.pos += 1;
                        }
                    }
                }
                b'$' | b'`' => {
                    flush(&mut parts, &mut lit_bytes, false);
                    if let Some(p) = self.lex_dollar(false)? {
                        parts.push(p);
                    } else {
                        lit_bytes.push(b'$');
                    }
                }
                _ => {
                    lit_bytes.push(c);
                    self.pos += 1;
                }
            }
        }
        flush(&mut parts, &mut lit_bytes, in_dq);
        Ok(parts)
    }

    /// Lex `$...` or a backtick substitution starting at the current position.
    fn lex_dollar(&mut self, quoted: bool) -> Result<Option<Part>, ParseError> {
        if self.ch() == Some(b'`') {
            self.pos += 1;
            let start = self.pos;
            let mut body = Vec::new();
            loop {
                match self.ch() {
                    Some(b'`') => break,
                    Some(b'\\') if matches!(self.at(1), Some(b'`') | Some(b'\\') | Some(b'$')) => {
                        body.push(self.at(1).unwrap());
                        self.pos += 2;
                    }
                    Some(c) => {
                        body.push(c);
                        self.pos += 1;
                    }
                    None => return Err(ParseError::Incomplete("unterminated backquote".into())),
                }
            }
            let _ = start;
            self.pos += 1;
            let list = parse(&String::from_utf8_lossy(&body))?;
            return Ok(Some(Part::Cmd { list: Rc::new(list), quoted }));
        }
        // at '$'
        match self.at(1) {
            Some(b'(') if self.at(2) == Some(b'(') => {
                self.pos += 3;
                let start = self.pos;
                let mut depth = 0;
                loop {
                    match self.ch() {
                        Some(b'(') => depth += 1,
                        Some(b')') if depth == 0 && self.at(1) == Some(b')') => break,
                        Some(b')') => depth -= 1,
                        None => return Err(ParseError::Incomplete("unterminated arithmetic".into())),
                        _ => {}
                    }
                    self.pos += 1;
                }
                let expr = String::from_utf8_lossy(&self.src[start..self.pos]).to_string();
                self.pos += 2;
                Ok(Some(Part::Arith { expr, quoted }))
            }
            Some(b'(') => {
                self.pos += 2;
                let saved_peek = self.peeked.take();
                let list = self.parse_list(&[")"])?;
                match self.next()? {
                    Tok::Op(")") => {}
                    Tok::Eof => return Err(ParseError::Incomplete("unterminated $(".into())),
                    t => return Err(ParseError::Syntax(format!("expected `)` got {:?}", t))),
                }
                self.peeked = saved_peek;
                Ok(Some(Part::Cmd { list: Rc::new(list), quoted }))
            }
            Some(b'{') => {
                self.pos += 2;
                if self.ch() == Some(b'#') && self.at(1).map(is_name_start).unwrap_or(false) {
                    self.pos += 1;
                    let name = self.read_name();
                    if self.ch() != Some(b'}') {
                        return Err(ParseError::Syntax("bad substitution".into()));
                    }
                    self.pos += 1;
                    return Ok(Some(Part::Len(name)));
                }
                let name = if self
                    .ch()
                    .map(|c| c.is_ascii_digit() || matches!(c, b'?' | b'#' | b'@' | b'*' | b'$' | b'!'))
                    .unwrap_or(false)
                {
                    let c = self.ch().unwrap();
                    self.pos += 1;
                    (c as char).to_string()
                } else {
                    self.read_name()
                };
                if name.is_empty() {
                    return Err(ParseError::Syntax("bad substitution".into()));
                }
                match self.ch() {
                    Some(b'}') => {
                        self.pos += 1;
                        Ok(Some(Part::Var { name, quoted }))
                    }
                    Some(_) => {
                        let mut op = String::new();
                        if self.ch() == Some(b':') {
                            op.push(':');
                            self.pos += 1;
                        }
                        match self.ch() {
                            Some(c @ (b'-' | b'=' | b'+' | b'?')) => {
                                op.push(c as char);
                                self.pos += 1;
                            }
                            Some(c @ (b'#' | b'%')) if op.is_empty() => {
                                op.push(c as char);
                                self.pos += 1;
                                if self.ch() == Some(c) {
                                    op.push(c as char);
                                    self.pos += 1;
                                }
                            }
                            _ => return Err(ParseError::Syntax("bad substitution".into())),
                        }
                        // Parse the argument word up to the matching '}'
                        let start = self.pos;
                        let mut depth = 0;
                        loop {
                            match self.ch() {
                                Some(b'{') => depth += 1,
                                Some(b'}') if depth == 0 => break,
                                Some(b'}') => depth -= 1,
                                Some(b'\\') => self.pos += 1,
                                None => return Err(ParseError::Incomplete("unterminated ${".into())),
                                _ => {}
                            }
                            self.pos += 1;
                        }
                        let arg_src = String::from_utf8_lossy(&self.src[start..self.pos]).to_string();
                        self.pos += 1;
                        let mut sub = Parser {
                            src: arg_src.as_bytes(),
                            pos: 0,
                            peeked: None,
                            pending_heredocs: vec![],
                            heredoc_bodies: vec![],
                        };
                        let arg = sub.lex_word_all()?;
                        Ok(Some(Part::VarOp { name, op, arg, quoted }))
                    }
                    None => Err(ParseError::Incomplete("unterminated ${".into())),
                }
            }
            Some(c) if is_name_start(c) => {
                self.pos += 1;
                let name = self.read_name();
                Ok(Some(Part::Var { name, quoted }))
            }
            Some(c) if c.is_ascii_digit() || matches!(c, b'?' | b'#' | b'@' | b'*' | b'$' | b'!' | b'-') => {
                self.pos += 2;
                Ok(Some(Part::Var { name: (c as char).to_string(), quoted }))
            }
            _ => {
                self.pos += 1;
                Ok(None)
            }
        }
    }

    /// Lex the whole remaining input as a single word (spaces are literal).
    fn lex_word_all(&mut self) -> Result<Word, ParseError> {
        let mut out = Vec::new();
        while self.pos < self.src.len() {
            let c = self.ch().unwrap();
            if is_meta(c) {
                out.push(Part::Quoted((c as char).to_string()));
                self.pos += 1;
                continue;
            }
            out.extend(self.lex_word(false)?);
        }
        Ok(out)
    }

    fn read_name(&mut self) -> String {
        let start = self.pos;
        while self.ch().map(is_name_char).unwrap_or(false) {
            self.pos += 1;
        }
        String::from_utf8_lossy(&self.src[start..self.pos]).to_string()
    }

    fn skip_newlines(&mut self) -> Result<(), ParseError> {
        while self.peek()? == Tok::Newline {
            self.next()?;
        }
        Ok(())
    }

    fn peek_reserved(&mut self) -> Result<Option<String>, ParseError> {
        if let Tok::Word(w, raw) = self.peek()? {
            if w.len() == 1 && matches!(&w[0], Part::Lit(_)) && RESERVED.contains(&raw.as_str()) {
                return Ok(Some(raw));
            }
        }
        Ok(None)
    }

    /// Parse a list until one of the `terminators` reserved words / ops is next.
    fn parse_list(&mut self, terminators: &[&str]) -> Result<List, ParseError> {
        let mut list = List::default();
        loop {
            self.skip_newlines()?;
            match self.peek()? {
                Tok::Eof => break,
                Tok::Op(o) if terminators.contains(&o) || o == ")" || o == ";;" => break,
                _ => {}
            }
            if let Some(r) = self.peek_reserved()? {
                if terminators.contains(&r.as_str()) {
                    break;
                }
            }
            let ao = self.parse_and_or()?;
            let mut bg = false;
            match self.peek()? {
                Tok::Op(";") | Tok::Newline => {
                    self.next()?;
                }
                Tok::Op("&") => {
                    self.next()?;
                    bg = true;
                }
                _ => {}
            }
            list.items.push((ao, bg));
        }
        Ok(list)
    }

    fn parse_and_or(&mut self) -> Result<AndOr, ParseError> {
        let first = self.parse_pipeline()?;
        let mut rest = Vec::new();
        loop {
            let op = match self.peek()? {
                Tok::Op("&&") => AndOrOp::And,
                Tok::Op("||") => AndOrOp::Or,
                _ => break,
            };
            self.next()?;
            self.skip_newlines()?;
            if self.peek()? == Tok::Eof {
                return Err(ParseError::Incomplete("expected command after operator".into()));
            }
            rest.push((op, self.parse_pipeline()?));
        }
        Ok(AndOr { first, rest })
    }

    fn parse_pipeline(&mut self) -> Result<Pipeline, ParseError> {
        let mut negate = false;
        if self.peek_reserved()?.as_deref() == Some("!") {
            self.next()?;
            negate = true;
        }
        let mut cmds = vec![self.parse_command()?];
        while let Tok::Op("|") | Tok::Op("|&") = self.peek()? {
            let t = self.next()?;
            if t == Tok::Op("|&") {
                if let Some(Command::Simple(s)) = cmds.last_mut() {
                    s.redirs.push(Redir { fd: 2, kind: RedirKind::DupOut, target: vec![Part::Lit("1".into())] });
                }
            }
            self.skip_newlines()?;
            if self.peek()? == Tok::Eof {
                return Err(ParseError::Incomplete("expected command after `|`".into()));
            }
            cmds.push(self.parse_command()?);
        }
        Ok(Pipeline { negate, cmds })
    }

    fn expect_reserved(&mut self, word: &str) -> Result<(), ParseError> {
        self.skip_newlines()?;
        match self.peek_reserved()? {
            Some(r) if r == word => {
                self.next()?;
                Ok(())
            }
            _ => match self.peek()? {
                Tok::Eof => Err(ParseError::Incomplete(format!("expected `{}`", word))),
                t => Err(ParseError::Syntax(format!("expected `{}`, found {}", word, tok_desc(&t)))),
            },
        }
    }

    fn parse_redirs(&mut self) -> Result<Vec<Redir>, ParseError> {
        let mut r = Vec::new();
        while let Tok::Redir(fd, op) = self.peek()? {
            self.next()?;
            r.push(self.finish_redir(fd, op)?);
        }
        Ok(r)
    }

    fn finish_redir(&mut self, fd: Option<i32>, op: &'static str) -> Result<Redir, ParseError> {
        let target = match self.next()? {
            Tok::Word(w, raw) => (w, raw),
            Tok::Eof | Tok::Newline => return Err(ParseError::Syntax("expected redirection target".into())),
            t => return Err(ParseError::Syntax(format!("unexpected {} after redirection", tok_desc(&t)))),
        };
        let (kind, dfd) = match op {
            ">" => (RedirKind::Out, 1),
            ">>" => (RedirKind::Append, 1),
            "<" => (RedirKind::In, 0),
            ">&" => {
                if fd.is_none() && !target.1.chars().all(|c| c.is_ascii_digit() || c == '-') {
                    (RedirKind::OutErr, 1)
                } else {
                    (RedirKind::DupOut, 1)
                }
            }
            "<&" => (RedirKind::DupIn, 0),
            "&>" => (RedirKind::OutErr, 1),
            "&>>" => (RedirKind::AppendErr, 1),
            "<<<" => (RedirKind::HereString, 0),
            "<<" | "<<-" => {
                let raw = target.1.clone();
                let quoted = raw.contains('\'') || raw.contains('"') || raw.contains('\\');
                let delim: String = raw.chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect();
                let idx = self.heredoc_bodies.len() + self.pending_heredocs.len();
                self.pending_heredocs.push((delim, op == "<<-", idx));
                (RedirKind::Heredoc { body: format!("\u{0}heredoc:{}", idx), expand: !quoted }, 0)
            }
            _ => unreachable!(),
        };
        Ok(Redir { fd: fd.unwrap_or(dfd), kind, target: target.0 })
    }

    fn parse_command(&mut self) -> Result<Command, ParseError> {
        if let Some(r) = self.peek_reserved()? {
            match r.as_str() {
                "if" => {
                    self.next()?;
                    let mut branches = Vec::new();
                    let cond = self.parse_list(&["then"])?;
                    self.expect_reserved("then")?;
                    let body = self.parse_list(&["elif", "else", "fi"])?;
                    branches.push((cond, body));
                    let mut else_ = None;
                    loop {
                        self.skip_newlines()?;
                        match self.peek_reserved()?.as_deref() {
                            Some("elif") => {
                                self.next()?;
                                let c = self.parse_list(&["then"])?;
                                self.expect_reserved("then")?;
                                let b = self.parse_list(&["elif", "else", "fi"])?;
                                branches.push((c, b));
                            }
                            Some("else") => {
                                self.next()?;
                                else_ = Some(self.parse_list(&["fi"])?);
                            }
                            Some("fi") => {
                                self.next()?;
                                break;
                            }
                            _ => {
                                if self.peek()? == Tok::Eof {
                                    return Err(ParseError::Incomplete("expected `fi`".into()));
                                }
                                return Err(ParseError::Syntax("expected `fi`".into()));
                            }
                        }
                    }
                    let redirs = self.parse_redirs()?;
                    return Ok(Command::If { branches, else_, redirs });
                }
                "while" | "until" => {
                    self.next()?;
                    let cond = self.parse_list(&["do"])?;
                    self.expect_reserved("do")?;
                    let body = self.parse_list(&["done"])?;
                    self.expect_reserved("done")?;
                    let redirs = self.parse_redirs()?;
                    return Ok(Command::While { cond, body, until: r == "until", redirs });
                }
                "for" => {
                    self.next()?;
                    let var = match self.next()? {
                        Tok::Word(_, raw) => raw,
                        _ => return Err(ParseError::Syntax("expected name after `for`".into())),
                    };
                    let mut items = None;
                    while let Tok::Newline | Tok::Op(";") = self.peek()? {
                        self.next()?;
                    }
                    if self.peek_reserved()?.as_deref() == Some("in") {
                        self.next()?;
                        let mut ws = Vec::new();
                        loop {
                            match self.peek()? {
                                Tok::Word(w, raw) if raw != "do" => {
                                    self.next()?;
                                    ws.push(w);
                                }
                                _ => break,
                            }
                        }
                        items = Some(ws);
                    }
                    while matches!(self.peek()?, Tok::Op(";") | Tok::Newline) {
                        self.next()?;
                    }
                    let body = {
                        self.expect_reserved("do")?;
                        let b = self.parse_list(&["done"])?;
                        self.expect_reserved("done")?;
                        b
                    };
                    let redirs = self.parse_redirs()?;
                    return Ok(Command::For { var, items, body, redirs });
                }
                "case" => {
                    self.next()?;
                    let word = match self.next()? {
                        Tok::Word(w, _) => w,
                        _ => return Err(ParseError::Syntax("expected word after `case`".into())),
                    };
                    self.expect_reserved("in")?;
                    let mut arms = Vec::new();
                    loop {
                        self.skip_newlines()?;
                        if self.peek_reserved()?.as_deref() == Some("esac") {
                            self.next()?;
                            break;
                        }
                        if self.peek()? == Tok::Op("(") {
                            self.next()?;
                        }
                        let mut pats = Vec::new();
                        loop {
                            match self.next()? {
                                Tok::Word(w, _) => pats.push(w),
                                Tok::Eof => return Err(ParseError::Incomplete("expected `esac`".into())),
                                t => {
                                    return Err(ParseError::Syntax(format!(
                                        "unexpected {} in case pattern",
                                        tok_desc(&t)
                                    )))
                                }
                            }
                            match self.next()? {
                                Tok::Op("|") => continue,
                                Tok::Op(")") => break,
                                Tok::Eof => return Err(ParseError::Incomplete("expected `)`".into())),
                                t => {
                                    return Err(ParseError::Syntax(format!(
                                        "unexpected {} in case pattern",
                                        tok_desc(&t)
                                    )))
                                }
                            }
                        }
                        let body = self.parse_list(&["esac", ";;"])?;
                        if self.peek()? == Tok::Op(";;") {
                            self.next()?;
                        }
                        arms.push((pats, body));
                        if self.peek()? == Tok::Eof {
                            return Err(ParseError::Incomplete("expected `esac`".into()));
                        }
                    }
                    let redirs = self.parse_redirs()?;
                    return Ok(Command::Case { word, arms, redirs });
                }
                "{" => {
                    self.next()?;
                    let body = self.parse_list(&["}"])?;
                    self.expect_reserved("}")?;
                    let redirs = self.parse_redirs()?;
                    return Ok(Command::Group(Rc::new(body), redirs));
                }
                "then" | "elif" | "else" | "fi" | "do" | "done" | "esac" | "}" | "in" => {
                    return Err(ParseError::Syntax(format!("unexpected `{}`", r)));
                }
                _ => {}
            }
        }
        if self.peek()? == Tok::Op("(") {
            self.next()?;
            let body = self.parse_list(&[")"])?;
            match self.next()? {
                Tok::Op(")") => {}
                Tok::Eof => return Err(ParseError::Incomplete("expected `)`".into())),
                t => return Err(ParseError::Syntax(format!("expected `)`, found {}", tok_desc(&t)))),
            }
            let redirs = self.parse_redirs()?;
            return Ok(Command::Subshell(Rc::new(body), redirs));
        }
        // Simple command (or function definition `name() { ... }`)
        let mut simple = Simple::default();
        loop {
            match self.peek()? {
                Tok::Word(w, raw) => {
                    if simple.words.is_empty() {
                        if let Some(eq) = raw.find('=') {
                            let name = &raw[..eq];
                            if !name.is_empty() && name.bytes().all(is_name_char) && is_name_start(name.as_bytes()[0]) {
                                self.next()?;
                                let value = split_assignment(&w, eq);
                                simple.assigns.push((name.to_string(), value));
                                continue;
                            }
                        }
                    }
                    self.next()?;
                    // function definition
                    if simple.words.is_empty() && simple.assigns.is_empty() && self.peek()? == Tok::Op("(") {
                        let save = self.pos;
                        self.next()?;
                        if self.peek()? == Tok::Op(")") {
                            self.next()?;
                            self.skip_newlines()?;
                            let body = self.parse_command()?;
                            return Ok(Command::Func { name: raw, body: Rc::new(body) });
                        }
                        self.pos = save;
                        self.peeked = None;
                        return Err(ParseError::Syntax("unexpected `(`".into()));
                    }
                    simple.words.push(w);
                }
                Tok::Redir(fd, op) => {
                    self.next()?;
                    let r = self.finish_redir(fd, op)?;
                    simple.redirs.push(r);
                }
                _ => break,
            }
        }
        if simple.words.is_empty() && simple.assigns.is_empty() && simple.redirs.is_empty() {
            return match self.peek()? {
                Tok::Eof => Err(ParseError::Incomplete("expected command".into())),
                t => Err(ParseError::Syntax(format!("unexpected {}", tok_desc(&t)))),
            };
        }
        Ok(Command::Simple(simple))
    }
}

fn tok_desc(t: &Tok) -> String {
    match t {
        Tok::Word(_, raw) => format!("`{}`", raw),
        Tok::Op(o) => format!("`{}`", o),
        Tok::Redir(_, o) => format!("`{}`", o),
        Tok::Newline => "newline".into(),
        Tok::Eof => "end of input".into(),
    }
}

fn utf8_len(first: u8) -> usize {
    match first {
        0..=0x7f => 1,
        0xc0..=0xdf => 2,
        0xe0..=0xef => 3,
        _ => 4,
    }
}

/// Given the parts of `NAME=value` where the `=` is at byte `eq` of the raw text,
/// return the value word.
fn split_assignment(w: &Word, eq: usize) -> Word {
    let _ = eq;
    let mut out = Vec::new();
    let mut found = false;
    for p in w {
        if found {
            out.push(p.clone());
            continue;
        }
        if let Part::Lit(s) = p {
            if let Some(i) = s.find('=') {
                found = true;
                let rest = &s[i + 1..];
                if !rest.is_empty() {
                    out.push(Part::Lit(rest.to_string()));
                }
                continue;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn simple_words(l: &List) -> Vec<String> {
        match &l.items[0].0.first.cmds[0] {
            Command::Simple(s) => s
                .words
                .iter()
                .map(|w| {
                    w.iter()
                        .map(|p| match p {
                            Part::Lit(s) | Part::Quoted(s) => s.clone(),
                            Part::Var { name, .. } => format!("${}", name),
                            _ => "?".into(),
                        })
                        .collect()
                })
                .collect(),
            _ => vec![],
        }
    }

    #[test]
    fn basics() {
        let l = parse("echo 'a b' \"c $HOME\" d\\ e").unwrap();
        assert_eq!(simple_words(&l), vec!["echo", "a b", "c $HOME", "d e"]);
        let l = parse("a && b || c; d &\n e | f 2>&1 > out.txt").unwrap();
        assert_eq!(l.items.len(), 3);
        assert_eq!(l.items[0].0.rest.len(), 2);
        assert!(l.items[1].1);
        let Command::Simple(s) = &l.items[2].0.first.cmds[1] else { panic!() };
        assert_eq!(s.redirs.len(), 2);
        assert_eq!(s.redirs[0].fd, 2);
        assert_eq!(s.redirs[0].kind, RedirKind::DupOut);
    }

    #[test]
    fn assignments_and_subst() {
        let l = parse("FOO=bar BAZ=\"x y\" node index.js $(echo hi) ${A:-def}").unwrap();
        let Command::Simple(s) = &l.items[0].0.first.cmds[0] else { panic!() };
        assert_eq!(s.assigns.len(), 2);
        assert_eq!(s.words.len(), 4);
        assert!(matches!(s.words[2][0], Part::Cmd { .. }));
        assert!(matches!(&s.words[3][0], Part::VarOp { op, .. } if op == ":-"));
    }

    #[test]
    fn compound() {
        let l = parse("if [ -f x ]; then echo y; elif true; then :; else echo n; fi").unwrap();
        assert!(matches!(l.items[0].0.first.cmds[0], Command::If { ref branches, .. } if branches.len() == 2));
        let l = parse("for f in a b c; do echo $f; done").unwrap();
        assert!(
            matches!(l.items[0].0.first.cmds[0], Command::For { ref items, .. } if items.as_ref().unwrap().len() == 3)
        );
        let l = parse("while false\ndo\n  echo x\ndone").unwrap();
        assert!(matches!(l.items[0].0.first.cmds[0], Command::While { .. }));
        let l = parse("greet() { echo hi $1; }\ngreet bob").unwrap();
        assert!(matches!(l.items[0].0.first.cmds[0], Command::Func { .. }));
        let l = parse("case $x in a|b) echo ab;; *) echo other;; esac").unwrap();
        assert!(matches!(l.items[0].0.first.cmds[0], Command::Case { ref arms, .. } if arms.len() == 2));
        let l = parse("(cd x && ls) | wc -l").unwrap();
        assert!(matches!(l.items[0].0.first.cmds[0], Command::Subshell(..)));
    }

    #[test]
    fn incomplete() {
        assert!(matches!(parse("echo 'abc"), Err(ParseError::Incomplete(_))));
        assert!(matches!(parse("a &&"), Err(ParseError::Incomplete(_))));
        assert!(matches!(parse("if true; then"), Err(ParseError::Incomplete(_))));
        assert!(matches!(parse("echo \"x"), Err(ParseError::Incomplete(_))));
        assert!(matches!(parse("fi"), Err(ParseError::Syntax(_))));
    }

    #[test]
    fn heredoc() {
        let l = parse("cat <<EOF > f\nline $X\nEOF\necho done").unwrap();
        let Command::Simple(s) = &l.items[0].0.first.cmds[0] else { panic!() };
        assert_eq!(s.redirs[0].kind, RedirKind::Heredoc { body: "line $X\n".into(), expand: true });
        assert_eq!(l.items.len(), 2);
    }
}
