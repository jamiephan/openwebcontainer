//! Native programs (coreutils & friends) and the command registry.

use crate::kernel::{Ctx, NativeMain};
use crate::path;
use crate::vfs::{FileType, WriteOpts};
use futures::future::LocalBoxFuture;
use std::collections::BTreeMap;

/// Commands installed as marker files in `/bin`.
pub const COREUTILS: &[&str] = &[
    "jsh",
    "sh",
    "bash",
    "ls",
    "cat",
    "cp",
    "mv",
    "rm",
    "mkdir",
    "rmdir",
    "touch",
    "ln",
    "head",
    "tail",
    "wc",
    "grep",
    "egrep",
    "sort",
    "uniq",
    "find",
    "tree",
    "which",
    "env",
    "printenv",
    "clear",
    "sleep",
    "date",
    "uname",
    "whoami",
    "hostname",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "seq",
    "tee",
    "xargs",
    "kill",
    "ps",
    "du",
    "stat",
    "curl",
    "wget",
    "open",
    "xdg-open",
    "chmod",
    "true",
    "false",
    "yes",
    "echo",
    "pwd",
    "test",
    "[",
    "printf",
    "nproc",
    "id",
    "tr",
    "cut",
    "rev",
    "md5sum",
    "sha1sum",
    "sha256sum",
    "base64",
    "diff",
    "less",
    "more",
    "jq",
    "git",
    "exit",
];

macro_rules! native {
    ($f:ident) => {
        (|ctx: Ctx| -> LocalBoxFuture<'static, i32> { Box::pin($f(ctx)) }) as NativeMain
    };
}

pub fn lookup(name: &str) -> Option<NativeMain> {
    Some(match name {
        "jsh" | "sh" | "bash" | "zsh" | "dash" => crate::shell::sh_main,
        "npm" => crate::npm::npm_main,
        "npx" => crate::npm::npx_main,
        "pnpm" => crate::npm::pnpm_main,
        "yarn" => crate::npm::yarn_main,
        "corepack" => native!(corepack),
        "ls" => native!(ls),
        "cat" => native!(cat),
        "cp" => native!(cp),
        "mv" => native!(mv),
        "rm" => native!(rm),
        "mkdir" => native!(mkdir),
        "rmdir" => native!(rmdir),
        "touch" => native!(touch),
        "ln" => native!(ln),
        "head" => native!(head),
        "tail" => native!(tail),
        "wc" => native!(wc),
        "grep" | "egrep" => native!(grep),
        "sort" => native!(sort),
        "uniq" => native!(uniq),
        "find" => native!(find),
        "tree" => native!(tree),
        "which" => native!(which),
        "env" | "printenv" => native!(env),
        "clear" => native!(clear),
        "sleep" => native!(sleep),
        "date" => native!(date),
        "uname" => native!(uname),
        "whoami" => native!(whoami),
        "id" => native!(id),
        "hostname" => native!(hostname),
        "basename" => native!(basename),
        "dirname" => native!(dirname),
        "realpath" | "readlink" => native!(realpath),
        "seq" => native!(seq),
        "tee" => native!(tee),
        "xargs" => native!(xargs),
        "kill" => native!(kill),
        "ps" => native!(ps),
        "du" => native!(du),
        "stat" => native!(stat),
        "curl" | "wget" => native!(curl),
        "open" | "xdg-open" => native!(open),
        "chmod" => native!(chmod),
        "true" => native!(true_),
        "false" => native!(false_),
        "yes" => native!(yes),
        "echo" | "pwd" | "test" | "[" | "printf" | "exit" => native!(via_shell),
        "nproc" => native!(nproc),
        "tr" => native!(tr),
        "cut" => native!(cut),
        "rev" => native!(rev),
        "md5sum" | "sha1sum" | "sha256sum" => native!(hashsum),
        "base64" => native!(base64_cmd),
        "diff" => native!(diff),
        "less" | "more" => native!(cat),
        "jq" => native!(jq),
        "git" => native!(git),
        _ => return None,
    })
}

/// Parse `-abc` style short flags (and long `--flag`) returning (flags, operands).
fn parse_flags(args: &[String]) -> (Vec<String>, Vec<String>) {
    let mut flags = Vec::new();
    let mut ops = Vec::new();
    let mut done = false;
    for a in args {
        if done || a == "-" || !a.starts_with('-') {
            ops.push(a.clone());
        } else if a == "--" {
            done = true;
        } else if let Some(l) = a.strip_prefix("--") {
            flags.push(l.to_string());
        } else {
            for c in a[1..].chars() {
                flags.push(c.to_string());
            }
        }
    }
    (flags, ops)
}

fn has(flags: &[String], f: &str) -> bool {
    flags.iter().any(|x| x == f)
}

async fn via_shell(ctx: Ctx) -> i32 {
    // echo/pwd/test/printf invoked as processes (e.g. via xargs or child_process): run in a shell.
    let mut argv = vec!["sh".to_string(), "-c".to_string(), "\"$@\"".to_string(), "sh".to_string()];
    argv.extend(ctx.argv.iter().cloned());
    let ctx2 = Ctx { argv, ..ctx };
    crate::shell::sh_main(ctx2).await
}

async fn true_(_ctx: Ctx) -> i32 {
    0
}
async fn false_(_ctx: Ctx) -> i32 {
    1
}

async fn yes(ctx: Ctx) -> i32 {
    let s = if ctx.argv.len() > 1 { ctx.argv[1..].join(" ") } else { "y".into() };
    let line = format!("{}\n", s).repeat(64);
    for _ in 0..1000 {
        if ctx.k.write_fd(&ctx.stdout, line.as_bytes()).is_err() {
            return 0;
        }
        ctx.k.host().sleep(0.0).await;
    }
    0
}

fn mode_string(mode: u32, ft: FileType) -> String {
    let t = match ft {
        FileType::Dir => 'd',
        FileType::Symlink => 'l',
        FileType::File => '-',
    };
    let mut s = String::from(t);
    for shift in [6, 3, 0] {
        let m = (mode >> shift) & 7;
        s.push(if m & 4 != 0 { 'r' } else { '-' });
        s.push(if m & 2 != 0 { 'w' } else { '-' });
        s.push(if m & 1 != 0 { 'x' } else { '-' });
    }
    s
}

fn fmt_time(ms: f64) -> String {
    let secs = (ms / 1000.0) as i64;
    let days = secs.div_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    let rem = secs.rem_euclid(86400);
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let _ = y;
    format!("{} {:>2} {:02}:{:02}", MONTHS[(m - 1) as usize], d, rem / 3600, (rem % 3600) / 60)
}

pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn human(n: u64) -> String {
    if n < 1024 {
        return format!("{}", n);
    }
    let units = ["K", "M", "G", "T"];
    let mut v = n as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < 3 {
        v /= 1024.0;
        i += 1;
    }
    if v < 10.0 {
        format!("{:.1}{}", v, units[i])
    } else {
        format!("{:.0}{}", v, units[i])
    }
}

fn color_name(name: &str, ft: FileType, mode: u32, tty: bool) -> String {
    if !tty {
        return name.to_string();
    }
    match ft {
        FileType::Dir => format!("\x1b[1;34m{}\x1b[0m", name),
        FileType::Symlink => format!("\x1b[1;36m{}\x1b[0m", name),
        FileType::File if mode & 0o111 != 0 => format!("\x1b[1;32m{}\x1b[0m", name),
        _ => name.to_string(),
    }
}

async fn ls(ctx: Ctx) -> i32 {
    let (flags, mut ops) = parse_flags(&ctx.argv[1..]);
    let all = has(&flags, "a") || has(&flags, "all");
    let almost = has(&flags, "A");
    let long = has(&flags, "l");
    let one = has(&flags, "1") || !ctx.stdout_is_tty();
    let human_sz = has(&flags, "h");
    let recursive = has(&flags, "R");
    let tty = ctx.stdout_is_tty();
    if ops.is_empty() {
        ops.push(".".into());
    }
    let mut status = 0;
    let multi = ops.len() > 1 || recursive;
    let mut queue: Vec<String> = ops.clone();
    let mut first = true;
    while !queue.is_empty() {
        let op = queue.remove(0);
        let p = ctx.abs(&op);
        let vfs = ctx.k.vfs();
        let st = match vfs.stat(&p).or_else(|_| vfs.lstat(&p)) {
            Ok(s) => s,
            Err(_) => {
                ctx.err(&format!("ls: cannot access '{}': No such file or directory\n", op));
                status = 2;
                continue;
            }
        };
        let mut entries: Vec<(String, FileType, crate::vfs::Stat)> = Vec::new();
        if st.file_type == FileType::Dir {
            if all {
                for n in [".", ".."] {
                    if let Ok(s) = vfs.stat(&path::join(&p, n)) {
                        entries.push((n.into(), FileType::Dir, s));
                    }
                }
            }
            for (name, _) in vfs.readdir(&p).unwrap_or_default() {
                if name.starts_with('.') && !all && !almost {
                    continue;
                }
                let child = path::join(&p, &name);
                if let Ok(s) = vfs.lstat(&child) {
                    entries.push((name, s.file_type, s));
                }
            }
        } else {
            entries.push((op.clone(), st.file_type, st.clone()));
        }
        if has(&flags, "t") {
            entries.sort_by(|a, b| b.2.mtime_ms.partial_cmp(&a.2.mtime_ms).unwrap());
        }
        if has(&flags, "r") {
            entries.reverse();
        }
        let mut out = String::new();
        if multi && st.file_type == FileType::Dir {
            if !first {
                out.push('\n');
            }
            out.push_str(&format!("{}:\n", op));
        }
        first = false;
        if long {
            let total: u64 = entries.iter().map(|e| e.2.blocks / 2).sum();
            if st.file_type == FileType::Dir {
                out.push_str(&format!("total {}\n", total));
            }
            let width = entries
                .iter()
                .map(|e| if human_sz { human(e.2.size).len() } else { e.2.size.to_string().len() })
                .max()
                .unwrap_or(1);
            for (name, ft, s) in &entries {
                let size = if human_sz { human(s.size) } else { s.size.to_string() };
                let mut line = format!(
                    "{} {:>2} user user {:>w$} {} {}",
                    mode_string(s.mode, *ft),
                    s.nlink,
                    size,
                    fmt_time(s.mtime_ms),
                    color_name(name, *ft, s.mode, tty),
                    w = width
                );
                if *ft == FileType::Symlink {
                    if let Ok(t) = vfs.readlink(&path::join(&p, name)) {
                        line.push_str(&format!(" -> {}", t));
                    }
                }
                out.push_str(&line);
                out.push('\n');
            }
        } else if one {
            for (name, ft, s) in &entries {
                out.push_str(&color_name(name, *ft, s.mode, tty));
                out.push('\n');
            }
        } else if !entries.is_empty() {
            let cols = ctx.columns() as usize;
            let w = entries.iter().map(|e| e.0.chars().count()).max().unwrap_or(1) + 2;
            let per_row = (cols / w).max(1);
            let rows = entries.len().div_ceil(per_row);
            for r in 0..rows {
                let mut line = String::new();
                for c in 0..per_row {
                    let i = c * rows + r;
                    if let Some((name, ft, s)) = entries.get(i) {
                        let pad = w - name.chars().count();
                        line.push_str(&color_name(name, *ft, s.mode, tty));
                        if c + 1 < per_row && i + rows < entries.len() {
                            line.push_str(&" ".repeat(pad));
                        }
                    }
                }
                out.push_str(line.trim_end());
                out.push('\n');
            }
        }
        if recursive && st.file_type == FileType::Dir {
            let subs: Vec<String> = entries
                .iter()
                .filter(|e| e.1 == FileType::Dir && e.0 != "." && e.0 != "..")
                .map(|e| if op == "." { e.0.clone() } else { format!("{}/{}", op.trim_end_matches('/'), e.0) })
                .collect();
            for (i, s) in subs.into_iter().enumerate() {
                queue.insert(i, s);
            }
        }
        drop(vfs);
        ctx.out(&out);
    }
    status
}

async fn cat(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let number = has(&flags, "n");
    let mut status = 0;
    let mut all = Vec::new();
    if ops.is_empty() || (ops.len() == 1 && ops[0] == "-") {
        if !number {
            loop {
                let chunk = ctx.read(65536).await;
                if chunk.is_empty() {
                    break;
                }
                ctx.out_bytes(&chunk);
            }
            return 0;
        }
        all = ctx.read_all().await;
    } else {
        for op in &ops {
            let p = ctx.abs(op);
            match ctx.k.vfs().read_file(&p) {
                Ok(d) => all.extend_from_slice(d),
                Err(e) => {
                    ctx.err(&format!(
                        "cat: {}: {}\n",
                        op,
                        if e == crate::errno::Errno::EISDIR { "Is a directory" } else { "No such file or directory" }
                    ));
                    status = 1;
                }
            }
        }
    }
    if number {
        let text = String::from_utf8_lossy(&all);
        let mut out = String::new();
        for (i, l) in text.lines().enumerate() {
            out.push_str(&format!("{:>6}\t{}\n", i + 1, l));
        }
        ctx.out(&out);
    } else {
        ctx.out_bytes(&all);
    }
    status
}

async fn cp(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let rec = has(&flags, "r") || has(&flags, "R") || has(&flags, "a") || has(&flags, "recursive");
    if ops.len() < 2 {
        ctx.err("cp: missing file operand\n");
        return 1;
    }
    let dest = ctx.abs(ops.last().unwrap());
    let dest_is_dir = ctx.k.vfs().is_dir(&dest);
    let mut status = 0;
    for src in &ops[..ops.len() - 1] {
        let s = ctx.abs(src);
        let target = if dest_is_dir { path::join(&dest, &path::basename(&s)) } else { dest.clone() };
        let is_dir = ctx.k.vfs().is_dir(&s);
        let r = if is_dir {
            if !rec {
                ctx.err(&format!("cp: -r not specified; omitting directory '{}'\n", src));
                status = 1;
                continue;
            }
            ctx.k.with_vfs(|v| v.copy_recursive(&s, &target))
        } else {
            ctx.k.with_vfs(|v| v.copy_file(&s, &target, false))
        };
        if let Err(e) = r {
            ctx.err(&format!("cp: cannot copy '{}': {}\n", src, e.description()));
            status = 1;
        }
    }
    status
}

async fn mv(ctx: Ctx) -> i32 {
    let (_flags, ops) = parse_flags(&ctx.argv[1..]);
    if ops.len() < 2 {
        ctx.err("mv: missing file operand\n");
        return 1;
    }
    let dest = ctx.abs(ops.last().unwrap());
    let dest_is_dir = ctx.k.vfs().is_dir(&dest);
    let mut status = 0;
    for src in &ops[..ops.len() - 1] {
        let s = ctx.abs(src);
        let target = if dest_is_dir { path::join(&dest, &path::basename(&s)) } else { dest.clone() };
        if let Err(e) = ctx.k.with_vfs(|v| v.rename(&s, &target)) {
            ctx.err(&format!("mv: cannot move '{}': {}\n", src, e.description()));
            status = 1;
        }
    }
    status
}

async fn rm(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let rec = has(&flags, "r") || has(&flags, "R") || has(&flags, "recursive");
    let force = has(&flags, "f") || has(&flags, "force");
    let dir_ok = has(&flags, "d");
    if ops.is_empty() && !force {
        ctx.err("rm: missing operand\n");
        return 1;
    }
    let mut status = 0;
    for op in &ops {
        let p = ctx.abs(op);
        if p == "/" {
            ctx.err("rm: it is dangerous to operate recursively on '/'\n");
            status = 1;
            continue;
        }
        let is_dir = ctx.k.vfs().lstat(&p).map(|s| s.file_type == FileType::Dir).unwrap_or(false);
        let r = if is_dir && !rec {
            if dir_ok {
                ctx.k.with_vfs(|v| v.rmdir(&p))
            } else {
                ctx.err(&format!("rm: cannot remove '{}': Is a directory\n", op));
                status = 1;
                continue;
            }
        } else {
            ctx.k.with_vfs(|v| v.rm(&p, rec, force))
        };
        if let Err(e) = r {
            ctx.err(&format!("rm: cannot remove '{}': {}\n", op, e.description()));
            status = 1;
        }
    }
    status
}

async fn mkdir(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let parents = has(&flags, "p") || has(&flags, "parents");
    let mut status = 0;
    for op in &ops {
        let p = ctx.abs(op);
        if let Err(e) = ctx.k.with_vfs(|v| v.mkdir(&p, parents)) {
            ctx.err(&format!("mkdir: cannot create directory '{}': {}\n", op, e.description()));
            status = 1;
        }
    }
    status
}

async fn rmdir(ctx: Ctx) -> i32 {
    let mut status = 0;
    for op in &ctx.argv[1..] {
        let p = ctx.abs(op);
        if let Err(e) = ctx.k.with_vfs(|v| v.rmdir(&p)) {
            ctx.err(&format!("rmdir: failed to remove '{}': {}\n", op, e.description()));
            status = 1;
        }
    }
    status
}

async fn touch(ctx: Ctx) -> i32 {
    let (_, ops) = parse_flags(&ctx.argv[1..]);
    let now = ctx.k.host().now();
    for op in &ops {
        let p = ctx.abs(op);
        let r = ctx.k.with_vfs(|v| {
            if v.exists(&p) {
                v.utimes(&p, now, now)
            } else {
                v.write_file(&p, b"", WriteOpts::overwrite())
            }
        });
        if let Err(e) = r {
            ctx.err(&format!("touch: cannot touch '{}': {}\n", op, e.description()));
            return 1;
        }
    }
    0
}

async fn ln(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    if ops.len() != 2 {
        ctx.err("ln: usage: ln [-sf] target link_name\n");
        return 1;
    }
    let link = ctx.abs(&ops[1]);
    let link = if ctx.k.vfs().is_dir(&link) { path::join(&link, &path::basename(&ops[0])) } else { link };
    if has(&flags, "f") {
        let _ = ctx.k.with_vfs(|v| v.rm(&link, false, true));
    }
    let r = if has(&flags, "s") {
        ctx.k.with_vfs(|v| v.symlink(&ops[0], &link))
    } else {
        let t = ctx.abs(&ops[0]);
        ctx.k.with_vfs(|v| v.link(&t, &link))
    };
    match r {
        Ok(()) => 0,
        Err(e) => {
            ctx.err(&format!("ln: failed to create link '{}': {}\n", ops[1], e.description()));
            1
        }
    }
}

async fn input_text(ctx: &Ctx, ops: &[String]) -> Result<String, String> {
    if ops.is_empty() || (ops.len() == 1 && ops[0] == "-") {
        return Ok(String::from_utf8_lossy(&ctx.read_all().await).into_owned());
    }
    let mut s = String::new();
    for op in ops {
        let p = ctx.abs(op);
        match ctx.k.vfs().read_file(&p) {
            Ok(d) => s.push_str(&String::from_utf8_lossy(d)),
            Err(_) => return Err(format!("{}: No such file or directory", op)),
        }
    }
    Ok(s)
}

fn num_arg(args: &[String], flag: &str, default: i64) -> (i64, Vec<String>) {
    let mut n = default;
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == flag {
            n = args.get(i + 1).and_then(|v| v.trim_start_matches('+').parse().ok()).unwrap_or(default);
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix(flag) {
            if let Ok(x) = v.parse() {
                n = x;
                i += 1;
                continue;
            }
        }
        if a.starts_with('-') && a[1..].chars().all(|c| c.is_ascii_digit()) && a.len() > 1 {
            n = a[1..].parse().unwrap_or(default);
            i += 1;
            continue;
        }
        rest.push(a.clone());
        i += 1;
    }
    (n, rest)
}

async fn head(ctx: Ctx) -> i32 {
    let (n, ops) = num_arg(&ctx.argv[1..], "-n", 10);
    if ops.is_empty() {
        // stream so `yes | head` terminates
        let mut lines = 0;
        let mut buf = Vec::new();
        loop {
            let chunk = ctx.read(65536).await;
            if chunk.is_empty() {
                break;
            }
            buf.extend(chunk);
            while let Some(i) = buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buf.drain(..=i).collect();
                ctx.out_bytes(&line);
                lines += 1;
                if lines >= n {
                    return 0;
                }
            }
        }
        ctx.out_bytes(&buf);
        return 0;
    }
    match input_text(&ctx, &ops).await {
        Ok(t) => {
            let out: Vec<&str> = t.split_inclusive('\n').take(n.max(0) as usize).collect();
            ctx.out(&out.concat());
            0
        }
        Err(e) => {
            ctx.err(&format!("head: {}\n", e));
            1
        }
    }
}

async fn tail(ctx: Ctx) -> i32 {
    let (n, ops) = num_arg(&ctx.argv[1..], "-n", 10);
    let ops: Vec<String> = ops.into_iter().filter(|o| o != "-f").collect();
    match input_text(&ctx, &ops).await {
        Ok(t) => {
            let lines: Vec<&str> = t.split_inclusive('\n').collect();
            let start = lines.len().saturating_sub(n.max(0) as usize);
            ctx.out(&lines[start..].concat());
            0
        }
        Err(e) => {
            ctx.err(&format!("tail: {}\n", e));
            1
        }
    }
}

async fn wc(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let (l, w, c) = (has(&flags, "l"), has(&flags, "w"), has(&flags, "c") || has(&flags, "m"));
    let all = !l && !w && !c;
    let files: Vec<Option<String>> = if ops.is_empty() { vec![None] } else { ops.into_iter().map(Some).collect() };
    let mut status = 0;
    for f in files {
        let text = match &f {
            None => String::from_utf8_lossy(&ctx.read_all().await).into_owned(),
            Some(name) => match ctx.k.vfs().read_file(&ctx.abs(name)) {
                Ok(d) => String::from_utf8_lossy(d).into_owned(),
                Err(_) => {
                    ctx.err(&format!("wc: {}: No such file or directory\n", name));
                    status = 1;
                    continue;
                }
            },
        };
        let mut parts = Vec::new();
        if l || all {
            parts.push(format!("{:>7}", text.matches('\n').count()));
        }
        if w || all {
            parts.push(format!("{:>7}", text.split_whitespace().count()));
        }
        if c || all {
            parts.push(format!("{:>7}", text.len()));
        }
        let mut line = parts.join(" ");
        if let Some(name) = f {
            line.push(' ');
            line.push_str(&name);
        }
        ctx.out(&format!("{}\n", line.trim_start_matches(' ').to_string().replace("      ", " ").trim()));
    }
    status
}

async fn grep(ctx: Ctx) -> i32 {
    let mut ignore = false;
    let mut invert = false;
    let mut number = false;
    let mut count = false;
    let mut recursive = false;
    let mut files_only = false;
    let mut fixed = false;
    let mut quiet = false;
    let mut word = false;
    let mut only = false;
    let mut pattern: Option<String> = None;
    let mut files = Vec::new();
    let mut args = ctx.argv[1..].iter();
    while let Some(a) = args.next() {
        if a == "-e" {
            pattern = args.next().cloned();
            continue;
        }
        if a.starts_with('-') && a.len() > 1 && !a.starts_with("--") {
            for c in a[1..].chars() {
                match c {
                    'i' => ignore = true,
                    'v' => invert = true,
                    'n' => number = true,
                    'c' => count = true,
                    'r' | 'R' => recursive = true,
                    'l' => files_only = true,
                    'F' => fixed = true,
                    'q' => quiet = true,
                    'w' => word = true,
                    'o' => only = true,
                    'E' | 'H' | 's' => {}
                    _ => {}
                }
            }
            continue;
        }
        if a.starts_with("--") {
            continue;
        }
        if pattern.is_none() {
            pattern = Some(a.clone());
        } else {
            files.push(a.clone());
        }
    }
    let Some(pat) = pattern else {
        ctx.err("usage: grep [-ivnclrFqwo] pattern [file...]\n");
        return 2;
    };
    let mut src =
        if fixed { regex_lite::escape(&pat) } else { pat.replace("\\|", "|").replace("\\(", "(").replace("\\)", ")") };
    if word {
        src = format!(r"\b(?:{})\b", src);
    }
    if ignore {
        src = format!("(?i){}", src);
    }
    let re = match regex_lite::Regex::new(&src) {
        Ok(r) => r,
        Err(e) => {
            ctx.err(&format!("grep: invalid pattern: {}\n", e));
            return 2;
        }
    };
    // Collect inputs
    let mut inputs: Vec<(Option<String>, String)> = Vec::new();
    if files.is_empty() {
        if recursive {
            files.push(".".into());
        } else {
            inputs.push((None, String::from_utf8_lossy(&ctx.read_all().await).into_owned()));
        }
    }
    for f in &files {
        let p = ctx.abs(f);
        let vfs = ctx.k.vfs();
        if vfs.is_dir(&p) {
            if !recursive {
                ctx.err(&format!("grep: {}: Is a directory\n", f));
                continue;
            }
            let mut list = Vec::new();
            let _ = vfs.walk_tree(&p, &mut |fp, ft| {
                if ft == FileType::File && !fp.contains("/node_modules/") && !fp.contains("/.git/") {
                    list.push(fp.to_string());
                }
            });
            for fp in list {
                if let Ok(d) = vfs.read_file(&fp) {
                    if d.contains(&0) {
                        continue;
                    }
                    let shown = if f == "." {
                        path::relative(&ctx.cwd, &fp)
                    } else {
                        format!("{}/{}", f.trim_end_matches('/'), path::relative(&p, &fp))
                    };
                    inputs.push((Some(shown), String::from_utf8_lossy(d).into_owned()));
                }
            }
        } else {
            match vfs.read_file(&p) {
                Ok(d) => inputs.push((Some(f.clone()), String::from_utf8_lossy(d).into_owned())),
                Err(_) => ctx.err(&format!("grep: {}: No such file or directory\n", f)),
            }
        }
    }
    let show_names = inputs.len() > 1 || recursive;
    let tty = ctx.stdout_is_tty();
    let mut found = false;
    let mut out = String::new();
    for (name, text) in &inputs {
        let mut n = 0;
        for (i, line) in text.lines().enumerate() {
            let m = re.is_match(line);
            if m != invert {
                n += 1;
                found = true;
                if quiet || files_only || count {
                    continue;
                }
                let mut prefix = String::new();
                if show_names {
                    if let Some(nm) = name {
                        prefix.push_str(&if tty { format!("\x1b[35m{}\x1b[0m:", nm) } else { format!("{}:", nm) });
                    }
                }
                if number {
                    prefix.push_str(&if tty { format!("\x1b[32m{}\x1b[0m:", i + 1) } else { format!("{}:", i + 1) });
                }
                if only && !invert {
                    for mm in re.find_iter(line) {
                        out.push_str(&format!("{}{}\n", prefix, mm.as_str()));
                    }
                } else if tty && !invert {
                    let hl = re.replace_all(line, |c: &regex_lite::Captures| format!("\x1b[1;31m{}\x1b[0m", &c[0]));
                    out.push_str(&format!("{}{}\n", prefix, hl));
                } else {
                    out.push_str(&format!("{}{}\n", prefix, line));
                }
            }
        }
        if files_only && n > 0 {
            out.push_str(&format!("{}\n", name.clone().unwrap_or_else(|| "(standard input)".into())));
        }
        if count {
            match (show_names, name) {
                (true, Some(nm)) => out.push_str(&format!("{}:{}\n", nm, n)),
                _ => out.push_str(&format!("{}\n", n)),
            }
        }
    }
    if !quiet {
        ctx.out(&out);
    }
    if found {
        0
    } else {
        1
    }
}

async fn sort(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let text = match input_text(&ctx, &ops).await {
        Ok(t) => t,
        Err(e) => {
            ctx.err(&format!("sort: {}\n", e));
            return 2;
        }
    };
    let mut lines: Vec<&str> = text.lines().collect();
    if has(&flags, "n") {
        lines.sort_by(|a, b| {
            let pa = a.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()).unwrap_or(0.0);
            let pb = b.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()).unwrap_or(0.0);
            pa.partial_cmp(&pb).unwrap_or(std::cmp::Ordering::Equal)
        });
    } else if has(&flags, "f") {
        lines.sort_by_key(|l| l.to_lowercase());
    } else {
        lines.sort();
    }
    if has(&flags, "r") {
        lines.reverse();
    }
    if has(&flags, "u") {
        lines.dedup();
    }
    let mut out = lines.join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    ctx.out(&out);
    0
}

async fn uniq(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let text = input_text(&ctx, &ops).await.unwrap_or_default();
    let mut out = String::new();
    let mut prev: Option<&str> = None;
    let mut n = 0;
    let flush = |out: &mut String, prev: Option<&str>, n: usize| {
        if let Some(p) = prev {
            if has(&flags, "d") && n < 2 {
                return;
            }
            if has(&flags, "c") {
                out.push_str(&format!("{:>7} {}\n", n, p));
            } else {
                out.push_str(&format!("{}\n", p));
            }
        }
    };
    for l in text.lines() {
        if Some(l) == prev {
            n += 1;
        } else {
            flush(&mut out, prev, n);
            prev = Some(l);
            n = 1;
        }
    }
    flush(&mut out, prev, n);
    ctx.out(&out);
    0
}

async fn find(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut roots = Vec::new();
    let mut i = 0;
    while i < args.len() && !args[i].starts_with('-') {
        roots.push(args[i].clone());
        i += 1;
    }
    if roots.is_empty() {
        roots.push(".".into());
    }
    let mut name: Option<(String, bool)> = None;
    let mut ty: Option<char> = None;
    let mut maxdepth = usize::MAX;
    let mut not_paths: Vec<String> = Vec::new();
    while i < args.len() {
        match args[i].as_str() {
            "-name" => name = args.get(i + 1).map(|s| (s.clone(), false)),
            "-iname" => name = args.get(i + 1).map(|s| (s.to_lowercase(), true)),
            "-type" => ty = args.get(i + 1).and_then(|s| s.chars().next()),
            "-maxdepth" => maxdepth = args.get(i + 1).and_then(|s| s.parse().ok()).unwrap_or(usize::MAX),
            "-not" | "!" => {
                if args.get(i + 1).map(|s| s == "-path").unwrap_or(false) {
                    if let Some(p) = args.get(i + 2) {
                        not_paths.push(p.clone());
                    }
                    i += 3;
                    continue;
                }
                i += 1;
                continue;
            }
            "-print" => {
                i += 1;
                continue;
            }
            _ => {}
        }
        i += 2;
    }
    let mut out = String::new();
    let vfs = ctx.k.vfs();
    for root in &roots {
        let base = ctx.abs(root);
        if !vfs.exists(&base) {
            ctx.err(&format!("find: '{}': No such file or directory\n", root));
            continue;
        }
        let _ = vfs.walk_tree(&base, &mut |p, ft| {
            let rel = path::relative(&base, p);
            let depth = if rel.is_empty() { 0 } else { rel.matches('/').count() + 1 };
            if depth > maxdepth {
                return;
            }
            let shown = if rel.is_empty() { root.clone() } else { format!("{}/{}", root.trim_end_matches('/'), rel) };
            if not_paths.iter().any(|np| glob_like(np, &shown)) {
                return;
            }
            if let Some(t) = ty {
                let ok = match t {
                    'f' => ft == FileType::File,
                    'd' => ft == FileType::Dir,
                    'l' => ft == FileType::Symlink,
                    _ => true,
                };
                if !ok {
                    return;
                }
            }
            if let Some((n, ci)) = &name {
                let b = path::basename(p);
                let b = if *ci { b.to_lowercase() } else { b };
                if !crate::vfs::glob_match(n, &b) {
                    return;
                }
            }
            out.push_str(&shown);
            out.push('\n');
        });
    }
    drop(vfs);
    ctx.out(&out);
    0
}

fn glob_like(pat: &str, s: &str) -> bool {
    crate::vfs::glob_match(&pat.replace("*", "**"), s)
}

async fn tree(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let all = has(&flags, "a");
    let root = ops.first().cloned().unwrap_or_else(|| ".".into());
    let base = ctx.abs(&root);
    let tty = ctx.stdout_is_tty();
    let mut out = format!("{}\n", color_name(&root, FileType::Dir, 0, tty));
    let (mut dirs, mut files) = (0, 0);
    #[allow(clippy::too_many_arguments)]
    fn walk(
        ctx: &Ctx,
        dir: &str,
        prefix: &str,
        out: &mut String,
        all: bool,
        tty: bool,
        dirs: &mut usize,
        files: &mut usize,
        depth: usize,
    ) {
        let vfs = ctx.k.vfs();
        let mut entries: Vec<(String, FileType)> = vfs.readdir(dir).unwrap_or_default();
        entries.retain(|(n, _)| all || !n.starts_with('.'));
        let len = entries.len();
        drop(vfs);
        for (i, (name, ft)) in entries.into_iter().enumerate() {
            let last = i + 1 == len;
            out.push_str(&format!(
                "{}{}{}\n",
                prefix,
                if last { "└── " } else { "├── " },
                color_name(&name, ft, 0, tty)
            ));
            if ft == FileType::Dir {
                *dirs += 1;
                if name != "node_modules" && depth < 12 {
                    let np = format!("{}{}", prefix, if last { "    " } else { "│   " });
                    walk(ctx, &path::join(dir, &name), &np, out, all, tty, dirs, files, depth + 1);
                }
            } else {
                *files += 1;
            }
        }
    }
    walk(&ctx, &base, "", &mut out, all, tty, &mut dirs, &mut files, 0);
    out.push_str(&format!("\n{} directories, {} files\n", dirs, files));
    ctx.out(&out);
    0
}

async fn which(ctx: Ctx) -> i32 {
    let path_var = ctx.env.get("PATH").cloned().unwrap_or_default();
    let mut status = 0;
    for name in ctx.argv[1..].iter().filter(|a| !a.starts_with('-')) {
        let mut found = false;
        for dir in path_var.split(':').filter(|d| !d.is_empty()) {
            let p = path::join(&path::resolve(&ctx.cwd, dir), name);
            if ctx.k.vfs().is_file(&p) {
                ctx.out(&format!("{}\n", p));
                found = true;
                break;
            }
        }
        if !found {
            status = 1;
        }
    }
    status
}

async fn env(ctx: Ctx) -> i32 {
    if ctx.name() == "printenv" {
        if let Some(n) = ctx.argv.get(1) {
            return match ctx.env.get(n) {
                Some(v) => {
                    ctx.out(&format!("{}\n", v));
                    0
                }
                None => 1,
            };
        }
    }
    // `env [-i] [NAME=VALUE]... [command [args]]`
    let mut env = ctx.env.clone();
    let mut i = 1;
    while i < ctx.argv.len() {
        let a = &ctx.argv[i];
        if a == "-i" {
            env.clear();
        } else if let Some((k, v)) = a.split_once('=') {
            env.insert(k.to_string(), v.to_string());
        } else {
            break;
        }
        i += 1;
    }
    if i < ctx.argv.len() {
        let argv = ctx.argv[i..].to_vec();
        let opts = crate::kernel::SpawnOpts {
            argv: argv.clone(),
            cwd: ctx.cwd.clone(),
            env,
            stdin: ctx.stdin.clone(),
            stdout: ctx.stdout.clone(),
            stderr: ctx.stderr.clone(),
            ppid: ctx.pid,
            pgid: ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid),
        };
        return match ctx.k.spawn(opts) {
            Ok(pid) => match ctx.k.wait(pid) {
                Some(w) => w.await,
                None => 1,
            },
            Err(_) => {
                ctx.err(&format!("env: '{}': No such file or directory\n", argv[0]));
                127
            }
        };
    }
    let mut out = String::new();
    for (k, v) in &env {
        out.push_str(&format!("{}={}\n", k, v));
    }
    ctx.out(&out);
    0
}

async fn clear(ctx: Ctx) -> i32 {
    ctx.out("\x1b[H\x1b[2J\x1b[3J");
    0
}

async fn sleep(ctx: Ctx) -> i32 {
    let mut total = 0.0;
    for a in &ctx.argv[1..] {
        let (num, mult) = match a.chars().last() {
            Some('s') => (&a[..a.len() - 1], 1.0),
            Some('m') => (&a[..a.len() - 1], 60.0),
            Some('h') => (&a[..a.len() - 1], 3600.0),
            _ => (a.as_str(), 1.0),
        };
        match num.parse::<f64>() {
            Ok(n) => total += n * mult,
            Err(_) => {
                ctx.err(&format!("sleep: invalid time interval '{}'\n", a));
                return 1;
            }
        }
    }
    ctx.k.host().sleep(total * 1000.0).await;
    0
}

async fn date(ctx: Ctx) -> i32 {
    let ms = ctx.k.host().now();
    if ctx.argv.get(1).map(|a| a == "+%s").unwrap_or(false) {
        ctx.out(&format!("{}\n", (ms / 1000.0) as i64));
        return 0;
    }
    let secs = (ms / 1000.0) as i64;
    let days = secs.div_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    let rem = secs.rem_euclid(86400);
    let wd = ((days + 4).rem_euclid(7)) as usize;
    const W: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if ctx.argv.get(1).map(|a| a.starts_with("+%Y-%m-%d") || a == "-I" || a == "--iso-8601").unwrap_or(false) {
        ctx.out(&format!("{:04}-{:02}-{:02}\n", y, m, d));
        return 0;
    }
    ctx.out(&format!(
        "{} {} {:>2} {:02}:{:02}:{:02} UTC {}\n",
        W[wd],
        M[(m - 1) as usize],
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        y
    ));
    0
}

async fn uname(ctx: Ctx) -> i32 {
    let (flags, _) = parse_flags(&ctx.argv[1..]);
    if has(&flags, "a") {
        ctx.out("Linux openwebcontainer 6.0.0-owc #1 SMP x86_64 GNU/Linux\n");
    } else if has(&flags, "m") || has(&flags, "p") {
        ctx.out("x86_64\n");
    } else if has(&flags, "r") {
        ctx.out("6.0.0-owc\n");
    } else {
        ctx.out("Linux\n");
    }
    0
}

async fn whoami(ctx: Ctx) -> i32 {
    ctx.out(&format!("{}\n", ctx.env.get("USER").cloned().unwrap_or_else(|| "user".into())));
    0
}

async fn id(ctx: Ctx) -> i32 {
    ctx.out("uid=1000(user) gid=1000(user) groups=1000(user)\n");
    0
}

async fn nproc(ctx: Ctx) -> i32 {
    ctx.out("4\n");
    0
}

async fn hostname(ctx: Ctx) -> i32 {
    let h = ctx.k.0.config.borrow().hostname.clone();
    ctx.out(&format!("{}\n", h));
    0
}

async fn basename(ctx: Ctx) -> i32 {
    let Some(p) = ctx.argv.get(1) else { return 1 };
    let mut b = path::basename(p);
    if let Some(suffix) = ctx.argv.get(2) {
        if b.ends_with(suffix.as_str()) && b != *suffix {
            b.truncate(b.len() - suffix.len());
        }
    }
    ctx.out(&format!("{}\n", b));
    0
}

async fn dirname(ctx: Ctx) -> i32 {
    let Some(p) = ctx.argv.get(1) else { return 1 };
    ctx.out(&format!("{}\n", path::dirname(p)));
    0
}

async fn realpath(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let readlink_mode = ctx.name() == "readlink" && !has(&flags, "f");
    let mut status = 0;
    for op in &ops {
        let p = ctx.abs(op);
        let r = if readlink_mode { ctx.k.vfs().readlink(&p) } else { ctx.k.vfs().realpath(&p) };
        match r {
            Ok(r) => ctx.out(&format!("{}\n", r)),
            Err(_) => status = 1,
        }
    }
    status
}

async fn seq(ctx: Ctx) -> i32 {
    let nums: Vec<i64> = ctx.argv[1..].iter().filter_map(|a| a.parse().ok()).collect();
    let (start, step, end) = match nums.len() {
        1 => (1, 1, nums[0]),
        2 => (nums[0], 1, nums[1]),
        3 => (nums[0], nums[1], nums[2]),
        _ => {
            ctx.err("seq: missing operand\n");
            return 1;
        }
    };
    if step == 0 {
        return 1;
    }
    let mut out = String::new();
    let mut i = start;
    while (step > 0 && i <= end) || (step < 0 && i >= end) {
        out.push_str(&format!("{}\n", i));
        i += step;
    }
    ctx.out(&out);
    0
}

async fn tee(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let append = has(&flags, "a");
    let mut files = Vec::new();
    for op in &ops {
        match ctx.k.open_file(&ctx.abs(op), if append { "a" } else { "w" }) {
            Ok(f) => files.push(f),
            Err(e) => ctx.err(&format!("tee: {}: {}\n", op, e.description())),
        }
    }
    loop {
        let chunk = ctx.read(65536).await;
        if chunk.is_empty() {
            break;
        }
        ctx.out_bytes(&chunk);
        for f in &files {
            let _ = ctx.k.write_fd(f, &chunk);
        }
    }
    0
}

async fn xargs(ctx: Ctx) -> i32 {
    let input = String::from_utf8_lossy(&ctx.read_all().await).into_owned();
    let items: Vec<String> = input.split_whitespace().map(String::from).collect();
    let mut cmd: Vec<String> = ctx.argv[1..].to_vec();
    let mut per = items.len().max(1);
    if cmd.first().map(|s| s == "-n").unwrap_or(false) {
        per = cmd.get(1).and_then(|n| n.parse().ok()).unwrap_or(1);
        cmd.drain(..2);
    }
    if cmd.is_empty() {
        cmd.push("echo".into());
    }
    let mut status = 0;
    for chunk in items.chunks(per.max(1)) {
        let mut argv = cmd.clone();
        argv.extend(chunk.iter().cloned());
        let script = argv.iter().map(|a| crate::shell::shell_quote(a)).collect::<Vec<_>>().join(" ");
        let opts = crate::kernel::SpawnOpts {
            argv: vec!["sh".into(), "-c".into(), script],
            cwd: ctx.cwd.clone(),
            env: ctx.env.clone(),
            stdin: std::rc::Rc::new(crate::kernel::io::OpenFile::Null),
            stdout: ctx.stdout.clone(),
            stderr: ctx.stderr.clone(),
            ppid: ctx.pid,
            pgid: ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid),
        };
        if let Ok(pid) = ctx.k.spawn(opts) {
            if let Some(w) = ctx.k.wait(pid) {
                let s = w.await;
                if s != 0 {
                    status = 123;
                }
            }
        }
        if items.is_empty() {
            break;
        }
    }
    status
}

async fn kill(ctx: Ctx) -> i32 {
    let mut sig = "SIGTERM".to_string();
    let mut status = 0;
    for a in &ctx.argv[1..] {
        if let Some(s) = a.strip_prefix('-') {
            sig = match s {
                "9" | "KILL" | "SIGKILL" => "SIGKILL".into(),
                "2" | "INT" | "SIGINT" => "SIGINT".into(),
                "15" | "TERM" | "SIGTERM" => "SIGTERM".into(),
                "1" | "HUP" | "SIGHUP" => "SIGHUP".into(),
                other => {
                    if other.starts_with("SIG") {
                        other.into()
                    } else {
                        format!("SIG{}", other)
                    }
                }
            };
            continue;
        }
        match a.parse::<u32>() {
            Ok(pid) => {
                if ctx.k.signal(pid, &sig).is_err() {
                    ctx.err(&format!("kill: ({}) - No such process\n", pid));
                    status = 1;
                }
            }
            Err(_) => {
                ctx.err(&format!("kill: invalid pid '{}'\n", a));
                status = 1;
            }
        }
    }
    status
}

async fn ps(ctx: Ctx) -> i32 {
    let mut out = String::from("  PID  PPID TYPE    CMD\n");
    for p in ctx.k.list_processes() {
        let argv: Vec<String> = p["argv"]
            .as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        out.push_str(&format!(
            "{:>5} {:>5} {:<7} {}\n",
            p["pid"].as_u64().unwrap_or(0),
            p["ppid"].as_u64().unwrap_or(0),
            p["kind"].as_str().unwrap_or(""),
            argv.join(" ")
        ));
    }
    ctx.out(&out);
    0
}

async fn du(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let ops = if ops.is_empty() { vec![".".to_string()] } else { ops };
    for op in ops {
        let p = ctx.abs(&op);
        let mut total = 0u64;
        let vfs = ctx.k.vfs();
        let _ = vfs.walk_tree(&p, &mut |fp, ft| {
            if ft == FileType::File {
                total += vfs.lstat(fp).map(|s| s.size).unwrap_or(0);
            }
        });
        drop(vfs);
        let size = if has(&flags, "h") { human(total) } else { total.div_ceil(1024).to_string() };
        ctx.out(&format!("{}\t{}\n", size, op));
    }
    0
}

async fn stat(ctx: Ctx) -> i32 {
    let mut status = 0;
    for op in &ctx.argv[1..] {
        match ctx.k.vfs().lstat(&ctx.abs(op)) {
            Ok(s) => ctx.out(&format!(
                "  File: {}\n  Size: {}\tBlocks: {}\tIO Block: {}\t{}\nInode: {}\tLinks: {}\nAccess: ({:o}/{})\nModify: {}\n",
                op,
                s.size,
                s.blocks,
                s.blksize,
                match s.file_type {
                    FileType::Dir => "directory",
                    FileType::File => "regular file",
                    FileType::Symlink => "symbolic link",
                },
                s.ino,
                s.nlink,
                s.mode & 0o7777,
                mode_string(s.mode, s.file_type),
                fmt_time(s.mtime_ms)
            )),
            Err(_) => {
                ctx.err(&format!("stat: cannot stat '{}': No such file or directory\n", op));
                status = 1;
            }
        }
    }
    status
}

async fn chmod(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let args: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if args.len() < 2 {
        ctx.err("chmod: missing operand\n");
        return 1;
    }
    for f in &args[1..] {
        let p = ctx.abs(f);
        let cur = ctx.k.vfs().stat(&p).map(|s| s.mode & 0o7777).unwrap_or(0o644);
        let mode = if let Ok(m) = u32::from_str_radix(args[0], 8) {
            m
        } else if args[0].contains("+x") {
            cur | 0o111
        } else if args[0].contains("-x") {
            cur & !0o111
        } else {
            cur
        };
        let _ = ctx.k.with_vfs(|v| v.chmod(&p, mode));
    }
    0
}

/// Status, headers and body of an HTTP response.
type HttpResponse = (u16, Vec<(String, String)>, Vec<u8>);

async fn curl(ctx: Ctx) -> i32 {
    let is_wget = ctx.name() == "wget";
    let mut url = None;
    let mut out_file: Option<String> = None;
    let mut method = "GET".to_string();
    let mut headers = Vec::new();
    let mut body: Option<Vec<u8>> = None;
    let mut include = false;
    let mut silent = is_wget;
    let mut remote_name = false;
    let mut args = ctx.argv[1..].iter();
    while let Some(a) = args.next() {
        match a.as_str() {
            "-o" | "-O" if is_wget || a == "-o" => out_file = args.next().cloned(),
            "-O" => remote_name = true,
            "-X" | "--request" => method = args.next().cloned().unwrap_or(method),
            "-H" | "--header" => {
                if let Some(h) = args.next() {
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push((k.trim().to_string(), v.trim().to_string()));
                    }
                }
            }
            "-d" | "--data" | "--data-raw" | "--data-binary" => {
                body = args.next().map(|d| d.as_bytes().to_vec());
                if method == "GET" {
                    method = "POST".into();
                }
            }
            "-i" | "--include" => include = true,
            "-s" | "--silent" | "-q" | "-sS" | "-fsSL" | "-sSL" | "-L" | "-f" | "-sL" | "-S" => silent = true,
            s if !s.starts_with('-') => url = Some(s.to_string()),
            _ => {}
        }
    }
    let _ = silent;
    let Some(url) = url else {
        ctx.err(&format!("{}: no URL specified\n", ctx.name()));
        return 2;
    };
    let url = if url.contains("://") { url } else { format!("http://{}", url) };
    // localhost → virtual network
    let parsed = url.split_once("://").map(|x| x.1).unwrap_or("").to_string();
    let host_port = parsed.split('/').next().unwrap_or("").to_string();
    let path_q = format!("/{}", parsed.split_once('/').map(|x| x.1).unwrap_or(""));
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().unwrap_or(80)),
        None => (host_port.clone(), if url.starts_with("https") { 443 } else { 80 }),
    };
    let result: Result<HttpResponse, String> =
        if matches!(host.as_str(), "localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]") {
            crate::npm::virtual_http(&ctx.k, port, &method, &path_q, headers, body.unwrap_or_default()).await
        } else {
            ctx.k
                .host()
                .fetch(crate::kernel::host::FetchRequest { url: url.clone(), method, headers, body })
                .await
                .map(|r| (r.status, r.headers, r.body))
        };
    match result {
        Ok((status, hs, data)) => {
            let target = out_file.or_else(|| {
                if remote_name || is_wget {
                    Some(path::basename(&url).split('?').next().unwrap_or("index.html").to_string())
                } else {
                    None
                }
            });
            if include {
                let mut head = format!("HTTP/1.1 {}\r\n", status);
                for (k, v) in &hs {
                    head.push_str(&format!("{}: {}\r\n", k, v));
                }
                head.push_str("\r\n");
                ctx.out(&head);
            }
            match target {
                Some(f) => {
                    let p = ctx.abs(if f.is_empty() { "index.html" } else { &f });
                    if let Err(e) = ctx.k.with_vfs(|v| v.write_file(&p, &data, WriteOpts::overwrite())) {
                        ctx.err(&format!("{}: {}\n", ctx.name(), e.description()));
                        return 23;
                    }
                    if is_wget {
                        ctx.err(&format!("saved '{}' [{} bytes]\n", f, data.len()));
                    }
                }
                None => ctx.out_bytes(&data),
            }
            if status >= 400 && is_wget {
                return 8;
            }
            0
        }
        Err(e) => {
            ctx.err(&format!("{}: ({}) {}\n", ctx.name(), 7, e));
            7
        }
    }
}

async fn open(ctx: Ctx) -> i32 {
    let target = ctx.argv.get(1).cloned().unwrap_or_default();
    ctx.k.host().event("xdg-open", serde_json::json!({ "text": target }));
    0
}

async fn corepack(ctx: Ctx) -> i32 {
    ctx.out("corepack: package managers are built in (npm, pnpm, yarn shims)\n");
    0
}

async fn tr(ctx: Ctx) -> i32 {
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let expand = |s: &str| -> Vec<char> {
        let s = crate::shell::unescape(s);
        let cs: Vec<char> = s.chars().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < cs.len() {
            if i + 2 < cs.len() && cs[i + 1] == '-' {
                for c in cs[i]..=cs[i + 2] {
                    out.push(c);
                }
                i += 3;
            } else {
                out.push(cs[i]);
                i += 1;
            }
        }
        out
    };
    let input = String::from_utf8_lossy(&ctx.read_all().await).into_owned();
    let set1 = expand(ops.first().map(|s| s.as_str()).unwrap_or(""));
    let out: String = if has(&flags, "d") {
        input.chars().filter(|c| !set1.contains(c)).collect()
    } else {
        let set2 = expand(ops.get(1).map(|s| s.as_str()).unwrap_or(""));
        input
            .chars()
            .map(|c| match set1.iter().position(|x| *x == c) {
                Some(i) => *set2.get(i).or(set2.last()).unwrap_or(&c),
                None => c,
            })
            .collect()
    };
    ctx.out(&out);
    0
}

async fn cut(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut delim = '\t';
    let mut fields: Vec<usize> = Vec::new();
    let mut files = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if let Some(d) = a.strip_prefix("-d") {
            delim = if d.is_empty() {
                i += 1;
                args.get(i).and_then(|s| s.chars().next()).unwrap_or('\t')
            } else {
                d.chars().next().unwrap()
            };
        } else if let Some(f) = a.strip_prefix("-f") {
            let spec = if f.is_empty() {
                i += 1;
                args.get(i).cloned().unwrap_or_default()
            } else {
                f.to_string()
            };
            for part in spec.split(',') {
                if let Some((a, b)) = part.split_once('-') {
                    let a: usize = a.parse().unwrap_or(1);
                    let b: usize = b.parse().unwrap_or(64);
                    fields.extend(a..=b);
                } else if let Ok(n) = part.parse() {
                    fields.push(n);
                }
            }
        } else {
            files.push(a.clone());
        }
        i += 1;
    }
    let text = input_text(&ctx, &files).await.unwrap_or_default();
    let mut out = String::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split(delim).collect();
        let sel: Vec<&str> = fields.iter().filter_map(|f| parts.get(f.wrapping_sub(1)).copied()).collect();
        out.push_str(&sel.join(&delim.to_string()));
        out.push('\n');
    }
    ctx.out(&out);
    0
}

async fn rev(ctx: Ctx) -> i32 {
    let (_, ops) = parse_flags(&ctx.argv[1..]);
    let text = input_text(&ctx, &ops).await.unwrap_or_default();
    let out: String = text.lines().map(|l| format!("{}\n", l.chars().rev().collect::<String>())).collect();
    ctx.out(&out);
    0
}

async fn hashsum(ctx: Ctx) -> i32 {
    use sha2::Digest;
    let (_, ops) = parse_flags(&ctx.argv[1..]);
    let inputs: Vec<(String, Vec<u8>)> = if ops.is_empty() {
        vec![("-".into(), ctx.read_all().await)]
    } else {
        ops.iter().filter_map(|o| ctx.k.vfs().read_file(&ctx.abs(o)).ok().map(|d| (o.clone(), d.to_vec()))).collect()
    };
    for (name, data) in inputs {
        let hex = match ctx.name() {
            "md5sum" => hex(&md5::Md5::digest(&data)),
            "sha1sum" => hex(&sha1::Sha1::digest(&data)),
            _ => hex(&sha2::Sha256::digest(&data)),
        };
        ctx.out(&format!("{}  {}\n", hex, name));
    }
    0
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

async fn base64_cmd(ctx: Ctx) -> i32 {
    use base64::Engine;
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let data = if ops.is_empty() {
        ctx.read_all().await
    } else {
        ctx.k.vfs().read_file(&ctx.abs(&ops[0])).map(|d| d.to_vec()).unwrap_or_default()
    };
    let e = base64::engine::general_purpose::STANDARD;
    if has(&flags, "d") || has(&flags, "decode") {
        let s: String = String::from_utf8_lossy(&data).chars().filter(|c| !c.is_whitespace()).collect();
        match e.decode(s) {
            Ok(d) => ctx.out_bytes(&d),
            Err(_) => {
                ctx.err("base64: invalid input\n");
                return 1;
            }
        }
    } else {
        ctx.out(&format!("{}\n", e.encode(&data)));
    }
    0
}

async fn diff(ctx: Ctx) -> i32 {
    let (_, ops) = parse_flags(&ctx.argv[1..]);
    if ops.len() != 2 {
        ctx.err("diff: usage: diff file1 file2\n");
        return 2;
    }
    let a = ctx.k.vfs().read_to_string(&ctx.abs(&ops[0])).unwrap_or_default();
    let b = ctx.k.vfs().read_to_string(&ctx.abs(&ops[1])).unwrap_or_default();
    if a == b {
        return 0;
    }
    let al: Vec<&str> = a.lines().collect();
    let bl: Vec<&str> = b.lines().collect();
    // LCS-based line diff
    let (n, m) = (al.len(), bl.len());
    if n * m > 4_000_000 {
        ctx.out(&format!("Files {} and {} differ\n", ops[0], ops[1]));
        return 1;
    }
    let mut dp = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if al[i] == bl[j] { dp[i + 1][j + 1] + 1 } else { dp[i + 1][j].max(dp[i][j + 1]) };
        }
    }
    let mut out = format!("--- {}\n+++ {}\n", ops[0], ops[1]);
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && al[i] == bl[j] {
            i += 1;
            j += 1;
        } else if j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j]) {
            out.push_str(&format!("+{}\n", bl[j]));
            j += 1;
        } else {
            out.push_str(&format!("-{}\n", al[i]));
            i += 1;
        }
    }
    ctx.out(&out);
    1
}

async fn jq(ctx: Ctx) -> i32 {
    // Minimal jq: supports `.`, `.a.b`, `.a[0]`, `keys`, `-r`.
    let (flags, ops) = parse_flags(&ctx.argv[1..]);
    let raw = has(&flags, "r");
    let filter = ops.first().cloned().unwrap_or_else(|| ".".into());
    let text = input_text(&ctx, &ops[1.min(ops.len())..]).await.unwrap_or_default();
    let v: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            ctx.err(&format!("jq: error: {}\n", e));
            return 2;
        }
    };
    let mut cur = v;
    if filter == "keys" {
        cur = serde_json::json!(cur.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default());
    } else {
        for seg in filter.trim_start_matches('.').split('.').filter(|s| !s.is_empty()) {
            let (key, idx) = match seg.find('[') {
                Some(i) => (&seg[..i], seg[i + 1..].trim_end_matches(']').parse::<usize>().ok()),
                None => (seg, None),
            };
            if !key.is_empty() {
                cur = cur.get(key).cloned().unwrap_or(serde_json::Value::Null);
            }
            if let Some(i) = idx {
                cur = cur.get(i).cloned().unwrap_or(serde_json::Value::Null);
            }
        }
    }
    let s = match (&cur, raw) {
        (serde_json::Value::String(s), true) => s.clone(),
        _ => serde_json::to_string_pretty(&cur).unwrap_or_default(),
    };
    ctx.out(&format!("{}\n", s));
    0
}

async fn git(ctx: Ctx) -> i32 {
    match ctx.argv.get(1).map(|s| s.as_str()) {
        Some("--version") | Some("version") => {
            ctx.out("git version 2.0.0 (openwebcontainer stub)\n");
            0
        }
        Some("rev-parse") => {
            ctx.err("fatal: not a git repository\n");
            128
        }
        _ => {
            ctx.err("git: not available in OpenWebContainer (stub)\n");
            1
        }
    }
}

/// Helper used by `npm` & friends: flat env map type.
pub type EnvMap = BTreeMap<String, String>;
