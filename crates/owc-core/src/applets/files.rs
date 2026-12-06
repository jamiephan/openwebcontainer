//! File utilities: truncate, mktemp, install, sync, link, unlink, df, split.

use super::{errno_msg, opts_or_exit, read_input, Rng};
use crate::kernel::Ctx;
use crate::path;
use crate::vfs::{FileType, WriteOpts};

fn size_with_suffix(s: &str) -> Option<u64> {
    let idx = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let n: u64 = s[..idx].parse().ok()?;
    let m: u64 = match &s[idx..] {
        "" => 1,
        "K" | "k" | "KiB" => 1 << 10,
        "KB" | "kB" => 1000,
        "M" | "MiB" => 1 << 20,
        "MB" => 1_000_000,
        "G" | "GiB" => 1 << 30,
        "GB" => 1_000_000_000,
        "T" | "TiB" => 1 << 40,
        _ => return None,
    };
    Some(n * m)
}

pub async fn truncate(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "s:cr:o", &["size", "reference"]);
    let no_create = o.has(&["c", "no-create"]);
    let reference = o.val(&["r", "reference"]).map(|r| ctx.k.vfs().stat(&ctx.abs(r)).map(|s| s.size));
    let spec = o.val(&["s", "size"]).map(String::from);
    if spec.is_none() && reference.is_none() {
        ctx.err("truncate: you must specify either '--size' or '--reference'\n");
        return 1;
    }
    if o.ops.is_empty() {
        ctx.err("truncate: missing file operand\n");
        return 1;
    }
    let base_ref = match reference {
        Some(Ok(n)) => Some(n),
        Some(Err(e)) => {
            ctx.err(&format!("truncate: cannot stat reference: {}\n", errno_msg(e)));
            return 1;
        }
        None => None,
    };
    let (op, num) = match &spec {
        Some(s) => {
            let (op, rest) = match s.chars().next() {
                Some(c @ ('+' | '-' | '<' | '>' | '/' | '%')) => (c, &s[1..]),
                _ => ('=', s.as_str()),
            };
            match size_with_suffix(rest) {
                Some(n) => (op, n),
                None => {
                    ctx.err(&format!("truncate: invalid number: '{}'\n", s));
                    return 1;
                }
            }
        }
        None => ('=', base_ref.unwrap_or(0)),
    };
    let mut status = 0;
    for f in &o.ops {
        let p = ctx.abs(f);
        let r = ctx.k.with_vfs(|v| {
            if !v.exists(&p) {
                if no_create {
                    return Ok(());
                }
                v.write_file(&p, b"", WriteOpts::overwrite())?;
            }
            let cur = base_ref.unwrap_or(v.stat(&p)?.size);
            let new = match op {
                '+' => cur + num,
                '-' => cur.saturating_sub(num),
                '<' => cur.min(num),
                '>' => cur.max(num),
                '/' if num > 0 => cur / num * num,
                '%' if num > 0 => cur.div_ceil(num) * num,
                _ => num,
            };
            v.truncate(&p, new)
        });
        if let Err(e) = r {
            ctx.err(&format!("truncate: cannot open '{}' for writing: {}\n", f, errno_msg(e)));
            status = 1;
        }
    }
    status
}

pub async fn mktemp(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "dqutp:", &["tmpdir", "suffix"]);
    let dir_mode = o.has(&["d", "directory"]);
    let dry = o.has(&["u", "dry-run"]);
    let quiet = o.has(&["q", "quiet"]);
    let suffix = o.val(&["suffix"]).unwrap_or("").to_string();
    let template = o.ops.first().cloned().unwrap_or_else(|| "tmp.XXXXXXXXXX".into());
    let tmpdir = o
        .val(&["p", "tmpdir"])
        .map(String::from)
        .or_else(|| ctx.env.get("TMPDIR").cloned())
        .unwrap_or_else(|| "/tmp".into());
    let base = if o.has(&["t"]) || o.has(&["p", "tmpdir"]) || o.ops.is_empty() {
        path::join(&tmpdir, &template)
    } else {
        ctx.abs(&template)
    };
    let xs = base.chars().rev().take_while(|c| *c == 'X').count();
    if xs < 3 {
        if !quiet {
            ctx.err(&format!("mktemp: too few X's in template '{}'\n", template));
        }
        return 1;
    }
    const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut rng = Rng::new(&ctx);
    for _ in 0..100 {
        let rand: String = (0..xs).map(|_| ALNUM[rng.below(ALNUM.len() as u64) as usize] as char).collect();
        let p = format!("{}{}{}", &base[..base.len() - xs], rand, suffix);
        if ctx.k.vfs().exists(&p) {
            continue;
        }
        if !dry {
            let r = ctx.k.with_vfs(|v| {
                if dir_mode {
                    v.mkdir(&p, false)?;
                    v.chmod(&p, 0o700)
                } else {
                    v.write_file(&p, b"", WriteOpts::overwrite())?;
                    v.chmod(&p, 0o600)
                }
            });
            if let Err(e) = r {
                if !quiet {
                    ctx.err(&format!(
                        "mktemp: failed to create {} via template '{}': {}\n",
                        if dir_mode { "directory" } else { "file" },
                        template,
                        errno_msg(e)
                    ));
                }
                return 1;
            }
        }
        ctx.out(&format!("{}\n", p));
        return 0;
    }
    1
}

fn parse_mode(s: &str, cur: u32) -> Option<u32> {
    if let Ok(m) = u32::from_str_radix(s, 8) {
        return Some(m);
    }
    // symbolic: [ugoa]*[+-=][rwx]*, comma separated
    let mut mode = cur;
    for clause in s.split(',') {
        let who_end = clause.find(['+', '-', '=']).unwrap_or(0);
        let who = &clause[..who_end];
        let op = clause[who_end..].chars().next()?;
        let perms = &clause[who_end + 1..];
        let mut bits = 0;
        for p in perms.chars() {
            bits |= match p {
                'r' => 0o444,
                'w' => 0o222,
                'x' => 0o111,
                _ => return None,
            };
        }
        let mut mask = 0;
        for w in if who.is_empty() { "a".chars() } else { who.chars() } {
            mask |= match w {
                'u' => 0o700,
                'g' => 0o070,
                'o' => 0o007,
                'a' => 0o777,
                _ => return None,
            };
        }
        match op {
            '+' => mode |= bits & mask,
            '-' => mode &= !(bits & mask),
            _ => mode = (mode & !mask) | (bits & mask),
        }
    }
    Some(mode)
}

pub async fn install(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "dDm:o:g:cpsvt:T", &["mode", "owner", "group", "target-directory"]);
    let mode = match o.val(&["m", "mode"]) {
        Some(m) => match parse_mode(m, 0o755) {
            Some(v) => v,
            None => {
                ctx.err(&format!("install: invalid mode '{}'\n", m));
                return 1;
            }
        },
        None => 0o755,
    };
    let verbose = o.has(&["v", "verbose"]);
    let mut status = 0;
    if o.has(&["d", "directory"]) {
        for d in &o.ops {
            let p = ctx.abs(d);
            if let Err(e) = ctx.k.with_vfs(|v| v.mkdir(&p, true).and_then(|_| v.chmod(&p, mode))) {
                ctx.err(&format!("install: cannot create directory '{}': {}\n", d, errno_msg(e)));
                status = 1;
            } else if verbose {
                ctx.out(&format!("install: creating directory '{}'\n", d));
            }
        }
        return status;
    }
    let (srcs, dest_dir, dest_file): (Vec<String>, Option<String>, Option<String>) =
        if let Some(t) = o.val(&["t", "target-directory"]) {
            (o.ops.clone(), Some(t.to_string()), None)
        } else if o.ops.len() < 2 {
            ctx.err("install: missing destination file operand\n");
            return 1;
        } else {
            let (last, rest) = o.ops.split_last().unwrap();
            let last_abs = ctx.abs(last);
            if (rest.len() > 1 || ctx.k.vfs().is_dir(&last_abs)) && !o.has(&["T"]) {
                (rest.to_vec(), Some(last.clone()), None)
            } else {
                (rest.to_vec(), None, Some(last.clone()))
            }
        };
    for s in &srcs {
        let src = ctx.abs(s);
        let dst = match (&dest_dir, &dest_file) {
            (Some(d), _) => path::join(&ctx.abs(d), &path::basename(&src)),
            (_, Some(f)) => ctx.abs(f),
            _ => unreachable!(),
        };
        let r = ctx.k.with_vfs(|v| {
            if o.has(&["D"]) {
                v.mkdir(&path::dirname(&dst), true)?;
            }
            let data = v.read_file(&src)?.to_vec();
            v.write_file(&dst, &data, WriteOpts::overwrite())?;
            v.chmod(&dst, mode)
        });
        match r {
            Ok(()) if verbose => ctx.out(&format!("'{}' -> '{}'\n", s, dst)),
            Ok(()) => {}
            Err(e) => {
                ctx.err(&format!("install: cannot install '{}': {}\n", s, errno_msg(e)));
                status = 1;
            }
        }
    }
    status
}

pub async fn sync(_ctx: Ctx) -> i32 {
    0
}

pub async fn link(ctx: Ctx) -> i32 {
    if ctx.argv.len() != 3 {
        ctx.err("link: usage: link FILE1 FILE2\n");
        return 1;
    }
    let (a, b) = (ctx.abs(&ctx.argv[1]), ctx.abs(&ctx.argv[2]));
    match ctx.k.with_vfs(|v| v.link(&a, &b)) {
        Ok(()) => 0,
        Err(e) => {
            ctx.err(&format!("link: cannot create link '{}' to '{}': {}\n", ctx.argv[2], ctx.argv[1], errno_msg(e)));
            1
        }
    }
}

pub async fn unlink(ctx: Ctx) -> i32 {
    if ctx.argv.len() != 2 {
        ctx.err("unlink: usage: unlink FILE\n");
        return 1;
    }
    let p = ctx.abs(&ctx.argv[1]);
    if ctx.k.vfs().file_type(&p) == Some(FileType::Dir) {
        ctx.err(&format!("unlink: cannot unlink '{}': Is a directory\n", ctx.argv[1]));
        return 1;
    }
    match ctx.k.with_vfs(|v| v.unlink(&p)) {
        Ok(()) => 0,
        Err(e) => {
            ctx.err(&format!("unlink: cannot unlink '{}': {}\n", ctx.argv[1], errno_msg(e)));
            1
        }
    }
}

/// Nominal capacity reported for the in-memory filesystem.
const FS_CAPACITY: u64 = 4 << 30;

pub async fn df(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "hHkmPTia", &[]);
    let (used, inodes) = {
        let v = ctx.k.vfs();
        (v.total_bytes(), v.inode_count() as u64)
    };
    let avail = FS_CAPACITY.saturating_sub(used);
    let pct = (used * 100).div_ceil(FS_CAPACITY.max(1));
    let typ = o.has(&["T", "print-type"]);
    let mut out = String::new();
    if o.has(&["i", "inodes"]) {
        let total = 1_000_000u64;
        out.push_str(&format!(
            "{:<14}{}{:>10} {:>10} {:>10} {:>5} Mounted on\n",
            "Filesystem",
            if typ { "Type   " } else { "" },
            "Inodes",
            "IUsed",
            "IFree",
            "IUse%"
        ));
        out.push_str(&format!(
            "{:<14}{}{:>10} {:>10} {:>10} {:>4}% /\n",
            "owcfs",
            if typ { "memfs  " } else { "" },
            total,
            inodes,
            total.saturating_sub(inodes),
            (inodes * 100).div_ceil(total)
        ));
        ctx.out(&out);
        return 0;
    }
    let human = o.has(&["h", "human-readable", "H", "si"]);
    let unit = if o.has(&["m"]) { 1 << 20 } else { 1024 };
    let fmt = |n: u64| -> String {
        if human {
            human_size(n)
        } else {
            n.div_ceil(unit).to_string()
        }
    };
    let hdr = if human {
        "Size"
    } else if unit == 1024 {
        "1K-blocks"
    } else {
        "1M-blocks"
    };
    out.push_str(&format!(
        "{:<14}{}{:>10} {:>10} {:>10} {:>5} Mounted on\n",
        "Filesystem",
        if typ { "Type   " } else { "" },
        hdr,
        "Used",
        "Available",
        "Use%"
    ));
    out.push_str(&format!(
        "{:<14}{}{:>10} {:>10} {:>10} {:>4}% /\n",
        "owcfs",
        if typ { "memfs  " } else { "" },
        fmt(FS_CAPACITY),
        fmt(used),
        fmt(avail),
        pct
    ));
    ctx.out(&out);
    0
}

pub fn human_size(n: u64) -> String {
    const U: [&str; 6] = ["", "K", "M", "G", "T", "P"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{}", n)
    } else if v < 10.0 {
        format!("{:.1}{}", (v * 10.0).ceil() / 10.0, U[i])
    } else {
        format!("{:.0}{}", v.ceil(), U[i])
    }
}

fn suffix(i: usize, len: usize, numeric: bool) -> Option<String> {
    let base = if numeric { 10 } else { 26 };
    let mut n = i;
    let mut s = vec![' '; len];
    for k in (0..len).rev() {
        let d = n % base;
        s[k] = if numeric { (b'0' + d as u8) as char } else { (b'a' + d as u8) as char };
        n /= base;
    }
    if n > 0 {
        return None;
    }
    Some(s.into_iter().collect())
}

pub async fn split(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "l:b:n:a:dx", &["lines", "bytes", "number", "suffix-length", "additional-suffix"]);
    let input = o.ops.first().map(String::as_str);
    let prefix = o.ops.get(1).cloned().unwrap_or_else(|| "x".into());
    let data = match read_input(&ctx, input).await {
        Ok(d) => d,
        Err(e) => {
            ctx.err(&format!("split: {}\n", e));
            return 1;
        }
    };
    let slen: usize = o.val(&["a", "suffix-length"]).and_then(|v| v.parse().ok()).unwrap_or(2);
    let numeric = o.has(&["d", "numeric-suffixes"]);
    let extra = o.val(&["additional-suffix"]).unwrap_or("").to_string();
    let mut chunks: Vec<&[u8]> = Vec::new();
    if let Some(b) = o.val(&["b", "bytes"]) {
        let Some(n) = size_with_suffix(b).filter(|n| *n > 0) else {
            ctx.err(&format!("split: invalid number of bytes: '{}'\n", b));
            return 1;
        };
        chunks.extend(data.chunks(n as usize));
    } else if let Some(n) = o.val(&["n", "number"]) {
        let Some(n) = n.parse::<usize>().ok().filter(|n| *n > 0) else {
            ctx.err(&format!("split: invalid number of chunks: '{}'\n", n));
            return 1;
        };
        let size = data.len() / n;
        let mut start = 0;
        for i in 0..n {
            let end = if i + 1 == n { data.len() } else { start + size };
            chunks.push(&data[start..end]);
            start = end;
        }
    } else {
        let n: usize = o.val(&["l", "lines"]).and_then(|v| v.parse().ok()).unwrap_or(1000).max(1);
        let ls: Vec<&[u8]> = data.split_inclusive(|b| *b == b'\n').collect();
        let mut start = 0;
        for group in ls.chunks(n) {
            let len: usize = group.iter().map(|l| l.len()).sum();
            chunks.push(&data[start..start + len]);
            start += len;
        }
    }
    for (i, c) in chunks.iter().enumerate() {
        let Some(sfx) = suffix(i, slen, numeric) else {
            ctx.err("split: output file suffixes exhausted\n");
            return 1;
        };
        let p = ctx.abs(&format!("{}{}{}", prefix, sfx, extra));
        if let Err(e) = ctx.k.with_vfs(|v| v.write_file(&p, c, WriteOpts::overwrite())) {
            ctx.err(&format!("split: {}: {}\n", p, errno_msg(e)));
            return 1;
        }
    }
    0
}
