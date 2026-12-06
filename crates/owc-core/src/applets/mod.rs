//! Busybox-style applets: text processing, file utilities, archivers, process tools, `sed`, `awk`.
//!
//! Everything here is implemented natively in Rust (compiled into the WASM kernel); commands are
//! registered in [`lookup`] and installed as marker files in `/bin` via [`NAMES`].

mod archive;
mod awk;
mod files;
mod sed;
mod sys;
mod text;

use crate::kernel::{Ctx, NativeMain};
use futures::future::LocalBoxFuture;

/// Applets installed in `/bin` (in addition to `builtins::COREUTILS`).
pub const NAMES: &[&str] = &[
    // text
    "tac",
    "nl",
    "fold",
    "expand",
    "unexpand",
    "paste",
    "comm",
    "join",
    "od",
    "hexdump",
    "hd",
    "xxd",
    "strings",
    "cmp",
    "shuf",
    "expr",
    "factor",
    "dos2unix",
    "unix2dos",
    "cksum",
    "sum",
    "crc32",
    "md5sum",
    "sha1sum",
    "sha224sum",
    "sha256sum",
    "sha384sum",
    "sha512sum",
    "base32",
    "tsort",
    "seq",
    "tr",
    "sort",
    "cut",
    "head",
    "tail",
    "uniq",
    "fmt",
    "column",
    "sed",
    "awk",
    "gawk",
    "nawk",
    // files
    "truncate",
    "mktemp",
    "install",
    "sync",
    "link",
    "unlink",
    "df",
    "split",
    "fsync",
    // archives
    "gzip",
    "gunzip",
    "zcat",
    "tar",
    "unzip",
    // system / processes
    "arch",
    "logname",
    "groups",
    "tty",
    "uptime",
    "free",
    "usleep",
    "timeout",
    "nohup",
    "nice",
    "time",
    "pidof",
    "pgrep",
    "pkill",
    "killall",
    "cal",
    "reset",
    "hostid",
    "watch",
    "date",
    "getconf",
    "users",
    "who",
    "w",
    "mesg",
];

macro_rules! native {
    ($f:path) => {
        (|ctx: Ctx| -> LocalBoxFuture<'static, i32> { Box::pin($f(ctx)) }) as NativeMain
    };
}

pub fn lookup(name: &str) -> Option<NativeMain> {
    Some(match name {
        "tac" => native!(text::tac),
        "nl" => native!(text::nl),
        "fold" => native!(text::fold),
        "expand" => native!(text::expand),
        "unexpand" => native!(text::unexpand),
        "paste" => native!(text::paste),
        "comm" => native!(text::comm),
        "join" => native!(text::join),
        "od" => native!(text::od),
        "hexdump" | "hd" => native!(text::hexdump),
        "xxd" => native!(text::xxd),
        "strings" => native!(text::strings),
        "cmp" => native!(text::cmp),
        "shuf" => native!(text::shuf),
        "expr" => native!(text::expr),
        "factor" => native!(text::factor),
        "dos2unix" | "unix2dos" => native!(text::dos2unix),
        "cksum" | "sum" | "crc32" => native!(text::cksum),
        "md5sum" | "sha1sum" | "sha224sum" | "sha256sum" | "sha384sum" | "sha512sum" => native!(text::hashsum),
        "base32" => native!(text::base32),
        "tsort" => native!(text::tsort),
        "seq" => native!(text::seq),
        "tr" => native!(text::tr),
        "sort" => native!(text::sort),
        "cut" => native!(text::cut),
        "head" => native!(text::head),
        "tail" => native!(text::tail),
        "uniq" => native!(text::uniq),
        "fmt" => native!(text::fmt),
        "column" => native!(text::column),
        "sed" => native!(sed::sed_main),
        "awk" | "gawk" | "nawk" => native!(awk::awk_main),
        "truncate" => native!(files::truncate),
        "mktemp" => native!(files::mktemp),
        "install" => native!(files::install),
        "sync" | "fsync" => native!(files::sync),
        "link" => native!(files::link),
        "unlink" => native!(files::unlink),
        "df" => native!(files::df),
        "split" => native!(files::split),
        "gzip" | "gunzip" | "zcat" => native!(archive::gzip),
        "tar" => native!(archive::tar),
        "unzip" => native!(archive::unzip),
        "arch" => native!(sys::arch),
        "logname" => native!(sys::logname),
        "groups" => native!(sys::groups),
        "tty" => native!(sys::tty),
        "uptime" => native!(sys::uptime),
        "free" => native!(sys::free),
        "usleep" => native!(sys::usleep),
        "timeout" => native!(sys::timeout),
        "nohup" | "nice" => native!(sys::nohup),
        "time" => native!(sys::time),
        "pidof" => native!(sys::pidof),
        "pgrep" | "pkill" => native!(sys::pgrep),
        "killall" => native!(sys::killall),
        "cal" => native!(sys::cal),
        "reset" => native!(sys::reset),
        "hostid" => native!(sys::hostid),
        "watch" => native!(sys::watch),
        "date" => native!(sys::date),
        "getconf" => native!(sys::getconf),
        "users" | "who" | "w" => native!(sys::who),
        "mesg" => native!(sys::mesg),
        _ => return None,
    })
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Simple getopt: `spec` lists option letters, a trailing `:` marks ones taking a value
/// (e.g. `"nr:s:"`). Long options (`--name[=value]`) are returned with their name.
/// Returns (options in order, operands). `-NUM` is reported as option `#` with the number.
pub(crate) struct Opts {
    pub opts: Vec<(String, Option<String>)>,
    pub ops: Vec<String>,
}

impl Opts {
    pub fn parse(args: &[String], spec: &str, long_with_value: &[&str]) -> Result<Opts, String> {
        let takes = |c: char| spec.find(c).map(|i| spec[i + 1..].starts_with(':')).unwrap_or(false);
        let mut opts = Vec::new();
        let mut ops = Vec::new();
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            i += 1;
            if a == "--" {
                ops.extend(args[i..].iter().cloned());
                break;
            }
            if let Some(l) = a.strip_prefix("--") {
                match l.split_once('=') {
                    Some((k, v)) => opts.push((k.to_string(), Some(v.to_string()))),
                    None if long_with_value.contains(&l) => {
                        let v = args.get(i).cloned();
                        if v.is_none() {
                            return Err(format!("option '--{}' requires an argument", l));
                        }
                        i += 1;
                        opts.push((l.to_string(), v));
                    }
                    None => opts.push((l.to_string(), None)),
                }
                continue;
            }
            if a.len() < 2 || !a.starts_with('-') {
                ops.push(a.clone());
                continue;
            }
            let body = &a[1..];
            if spec.contains('#') && body.chars().all(|c| c.is_ascii_digit()) {
                opts.push(("#".into(), Some(body.to_string())));
                continue;
            }
            let chars: Vec<char> = body.chars().collect();
            let mut j = 0;
            while j < chars.len() {
                let c = chars[j];
                if !spec.contains(c) || c == ':' {
                    return Err(format!("invalid option -- '{}'", c));
                }
                if takes(c) {
                    let rest: String = chars[j + 1..].iter().collect();
                    let v = if !rest.is_empty() {
                        rest
                    } else if i < args.len() {
                        i += 1;
                        args[i - 1].clone()
                    } else {
                        return Err(format!("option requires an argument -- '{}'", c));
                    };
                    opts.push((c.to_string(), Some(v)));
                    break;
                }
                opts.push((c.to_string(), None));
                j += 1;
            }
        }
        Ok(Opts { opts, ops })
    }
    pub fn has(&self, names: &[&str]) -> bool {
        self.opts.iter().any(|(k, _)| names.contains(&k.as_str()))
    }
    /// Last value given for any of `names`.
    pub fn val(&self, names: &[&str]) -> Option<&str> {
        self.opts.iter().rev().find(|(k, _)| names.contains(&k.as_str())).and_then(|(_, v)| v.as_deref())
    }
    pub fn vals(&self, names: &[&str]) -> Vec<&str> {
        self.opts.iter().filter(|(k, _)| names.contains(&k.as_str())).filter_map(|(_, v)| v.as_deref()).collect()
    }
}

/// Parse options or print `name: error` and return exit code 1 (or 2 if `code` says so).
macro_rules! opts_or_exit {
    ($ctx:expr, $spec:expr) => {
        opts_or_exit!($ctx, $spec, &[], 1)
    };
    ($ctx:expr, $spec:expr, $long:expr) => {
        opts_or_exit!($ctx, $spec, $long, 1)
    };
    ($ctx:expr, $spec:expr, $long:expr, $code:expr) => {
        match crate::applets::Opts::parse(&$ctx.argv[1..], $spec, $long) {
            Ok(o) => o,
            Err(e) => {
                $ctx.err(&format!("{}: {}\n", $ctx.name(), e));
                return $code;
            }
        }
    };
}
pub(crate) use opts_or_exit;

/// Read one input operand: `-` (or none) is stdin, otherwise a file in the VFS.
pub(crate) async fn read_input(ctx: &Ctx, op: Option<&str>) -> Result<Vec<u8>, String> {
    match op {
        None | Some("-") => Ok(ctx.read_all().await),
        Some(f) => {
            let p = ctx.abs(f);
            let vfs = ctx.k.vfs();
            match vfs.read_file(&p) {
                Ok(d) => Ok(d.to_vec()),
                Err(e) => Err(format!("{}: {}", f, errno_msg(e))),
            }
        }
    }
}

/// Concatenate all operands (stdin when empty), reporting unreadable files on stderr.
/// Returns (data, had_error).
pub(crate) async fn read_inputs(ctx: &Ctx, ops: &[String]) -> (Vec<u8>, bool) {
    if ops.is_empty() {
        return (ctx.read_all().await, false);
    }
    let mut all = Vec::new();
    let mut bad = false;
    for op in ops {
        match read_input(ctx, Some(op)).await {
            Ok(d) => all.extend(d),
            Err(e) => {
                ctx.err(&format!("{}: {}\n", ctx.name(), e));
                bad = true;
            }
        }
    }
    (all, bad)
}

pub(crate) fn errno_msg(e: crate::errno::Errno) -> &'static str {
    use crate::errno::Errno;
    match e {
        Errno::ENOENT => "No such file or directory",
        Errno::EISDIR => "Is a directory",
        Errno::ENOTDIR => "Not a directory",
        Errno::EEXIST => "File exists",
        Errno::EACCES => "Permission denied",
        Errno::ENOTEMPTY => "Directory not empty",
        _ => e.description(),
    }
}

/// Split into lines, keeping track of whether the final line had a newline.
pub(crate) fn lines(data: &[u8]) -> Vec<String> {
    let s = String::from_utf8_lossy(data);
    let mut v: Vec<String> = s.split('\n').map(String::from).collect();
    if v.last().map(|l| l.is_empty()).unwrap_or(false) {
        v.pop();
    }
    v
}

/// Spawn `argv` as a child of the current process sharing its stdio; returns the child's pid.
pub(crate) fn spawn_child(ctx: &Ctx, argv: Vec<String>) -> Result<crate::kernel::Pid, String> {
    let opts = crate::kernel::SpawnOpts {
        argv: argv.clone(),
        cwd: ctx.cwd.clone(),
        env: ctx.env.clone(),
        stdin: ctx.stdin.clone(),
        stdout: ctx.stdout.clone(),
        stderr: ctx.stderr.clone(),
        ppid: ctx.pid,
        pgid: ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid),
    };
    ctx.k.spawn(opts).map_err(|_| format!("{}: No such file or directory", argv[0]))
}

/// Run `argv` to completion as a child; returns its exit status (127 when it can't be started).
pub(crate) async fn run_child(ctx: &Ctx, argv: Vec<String>) -> i32 {
    match spawn_child(ctx, argv) {
        Ok(pid) => match ctx.k.wait(pid) {
            Some(w) => w.await,
            None => 1,
        },
        Err(e) => {
            ctx.err(&format!("{}: {}\n", ctx.name(), e));
            127
        }
    }
}

/// POSIX bracket-class translation for regex-lite (which only understands ASCII classes via `\d` etc).
pub(crate) fn posix_classes(re: &str) -> String {
    re.replace("[:alpha:]", "a-zA-Z")
        .replace("[:digit:]", "0-9")
        .replace("[:alnum:]", "a-zA-Z0-9")
        .replace("[:upper:]", "A-Z")
        .replace("[:lower:]", "a-z")
        .replace("[:space:]", " \\t\\n\\r\\x0B\\x0C")
        .replace("[:blank:]", " \\t")
        .replace("[:punct:]", "!-/:-@\\[-`{-~")
        .replace("[:xdigit:]", "0-9A-Fa-f")
        .replace("[:cntrl:]", "\\x00-\\x1F\\x7F")
        .replace("[:print:]", " -~")
        .replace("[:graph:]", "!-~")
}

/// Convert a POSIX basic regular expression into the ERE-ish syntax regex-lite accepts.
pub(crate) fn bre_to_ere(bre: &str) -> String {
    let cs: Vec<char> = bre.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let mut in_bracket = false;
    while i < cs.len() {
        let c = cs[i];
        if in_bracket {
            if c == ']' && !out.ends_with('[') && !out.ends_with("[^") {
                in_bracket = false;
            }
            if c == '\\' {
                out.push_str("\\\\");
            } else if c == '[' && cs.get(i + 1) == Some(&':') {
                // keep [:class:] intact
                let end = (i + 2..cs.len().saturating_sub(1)).find(|&j| cs[j] == ':' && cs[j + 1] == ']');
                if let Some(e) = end {
                    out.extend(&cs[i..e + 2]);
                    i = e + 2;
                    continue;
                }
                out.push_str("\\[");
            } else if c == '[' {
                out.push_str("\\[");
            } else {
                out.push(c);
            }
            i += 1;
            continue;
        }
        match c {
            '\\' if i + 1 < cs.len() => {
                let n = cs[i + 1];
                match n {
                    '(' | ')' | '{' | '}' | '|' | '+' | '?' => out.push(n),
                    '<' | '>' => out.push_str("\\b"),
                    'n' => out.push_str("\\n"),
                    't' => out.push_str("\\t"),
                    _ => {
                        out.push('\\');
                        out.push(n);
                    }
                }
                i += 2;
                continue;
            }
            '(' | ')' | '{' | '}' | '|' | '+' | '?' => {
                out.push('\\');
                out.push(c);
            }
            '*' if out.is_empty() || out.ends_with('^') || out.ends_with("\\(") || out.ends_with('(') => {
                out.push_str("\\*")
            }
            '[' => {
                in_bracket = true;
                out.push('[');
                if cs.get(i + 1) == Some(&'^') {
                    out.push('^');
                    i += 1;
                }
                if cs.get(i + 1) == Some(&']') {
                    out.push_str("\\]");
                    i += 1;
                }
            }
            _ => out.push(c),
        }
        i += 1;
    }
    posix_classes(&out)
}

/// Make an ERE acceptable to regex-lite: POSIX classes, `\<`/`\>`, and literal `]`/`\` inside brackets.
pub(crate) fn ere_fixup(ere: &str) -> String {
    let cs: Vec<char> = ere.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let mut in_bracket = false;
    while i < cs.len() {
        let c = cs[i];
        if in_bracket {
            if c == ']' {
                in_bracket = false;
                out.push(c);
            } else if c == '[' && cs.get(i + 1) == Some(&':') {
                if let Some(e) = (i + 2..cs.len().saturating_sub(1)).find(|&j| cs[j] == ':' && cs[j + 1] == ']') {
                    out.extend(&cs[i..e + 2]);
                    i = e + 2;
                    continue;
                }
                out.push_str("\\[");
            } else if c == '[' {
                out.push_str("\\[");
            } else if c == '\\' {
                out.push_str("\\\\");
            } else {
                out.push(c);
            }
            i += 1;
            continue;
        }
        match c {
            '\\' if i + 1 < cs.len() => {
                match cs[i + 1] {
                    '<' | '>' => out.push_str("\\b"),
                    n => {
                        out.push('\\');
                        out.push(n);
                    }
                }
                i += 2;
                continue;
            }
            '[' => {
                in_bracket = true;
                out.push('[');
                if cs.get(i + 1) == Some(&'^') {
                    out.push('^');
                    i += 1;
                }
                if cs.get(i + 1) == Some(&']') {
                    out.push_str("\\]");
                    i += 1;
                }
            }
            '{' if !cs.get(i + 1).map(|c| c.is_ascii_digit()).unwrap_or(false) => out.push_str("\\{"),
            _ => out.push(c),
        }
        i += 1;
    }
    posix_classes(&out)
}

/// Tiny xorshift PRNG seeded from the host clock (for shuf/mktemp).
pub(crate) struct Rng(u64);
impl Rng {
    pub fn new(ctx: &Ctx) -> Rng {
        let t = ctx.k.host().now().to_bits() ^ ((ctx.pid as u64) << 32) ^ 0x9E37_79B9_7F4A_7C15;
        Rng(t | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}
