//! Archivers: gzip/gunzip/zcat, tar, unzip.

use super::{errno_msg, opts_or_exit, read_input};
use crate::kernel::Ctx;
use crate::npm::tar as untar;
use crate::path;
use crate::vfs::{FileType, WriteOpts};
use std::io::{Read, Write};

pub fn gzip_bytes(data: &[u8], level: u32) -> Vec<u8> {
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(level.min(9)));
    let _ = e.write_all(data);
    e.finish().unwrap_or_default()
}

pub async fn gzip(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "cdfkqtvnlrS:123456789", &["suffix"]);
    let name = ctx.name().to_string();
    let decompress = o.has(&["d", "decompress", "uncompress"]) || name == "gunzip" || name == "zcat";
    let to_stdout = o.has(&["c", "stdout", "to-stdout"]) || name == "zcat";
    let keep = o.has(&["k", "keep"]);
    let force = o.has(&["f", "force"]);
    let test = o.has(&["t", "test"]);
    let verbose = o.has(&["v", "verbose"]);
    let sfx = o.val(&["S", "suffix"]).unwrap_or(".gz").to_string();
    let level = o
        .opts
        .iter()
        .rev()
        .find_map(|(k, _)| k.parse::<u32>().ok())
        .or_else(|| {
            if o.has(&["best"]) {
                Some(9)
            } else if o.has(&["fast"]) {
                Some(1)
            } else {
                None
            }
        })
        .unwrap_or(6);
    let decode = |d: &[u8]| -> Result<Vec<u8>, String> {
        if !untar::is_gzip(d) && !d.is_empty() {
            return Err("not in gzip format".into());
        }
        let mut out = Vec::new();
        flate2::read::MultiGzDecoder::new(d).read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    };
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let mut status = 0;
    for f in &ops {
        let data = match read_input(&ctx, Some(f)).await {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("{}: {}\n", name, e));
                status = 1;
                continue;
            }
        };
        if f == "-" {
            if decompress {
                match decode(&data) {
                    Ok(d) if !test => ctx.out_bytes(&d),
                    Ok(_) => {}
                    Err(e) => {
                        ctx.err(&format!("{}: stdin: {}\n", name, e));
                        status = 1;
                    }
                }
            } else {
                ctx.out_bytes(&gzip_bytes(&data, level));
            }
            continue;
        }
        let src = ctx.abs(f);
        if decompress {
            let out = match decode(&data) {
                Ok(d) => d,
                Err(e) => {
                    ctx.err(&format!("{}: {}: {}\n", name, f, e));
                    status = 1;
                    continue;
                }
            };
            if test {
                if verbose {
                    ctx.err(&format!("{}:\t OK\n", f));
                }
                continue;
            }
            if to_stdout {
                ctx.out_bytes(&out);
                continue;
            }
            let Some(dst) = src.strip_suffix(sfx.as_str()).or_else(|| src.strip_suffix(".tgz")).map(String::from)
            else {
                ctx.err(&format!("{}: {}: unknown suffix -- ignored\n", name, f));
                status = 1;
                continue;
            };
            let dst = if src.ends_with(".tgz") { format!("{}.tar", dst) } else { dst };
            if ctx.k.vfs().exists(&dst) && !force {
                ctx.err(&format!("{}: {} already exists\n", name, path::basename(&dst)));
                status = 1;
                continue;
            }
            let r = ctx.k.with_vfs(|v| {
                v.write_file(&dst, &out, WriteOpts::overwrite())?;
                if !keep {
                    v.unlink(&src)?;
                }
                Ok(())
            });
            if let Err(e) = r {
                ctx.err(&format!("{}: {}: {}\n", name, f, errno_msg(e)));
                status = 1;
            }
        } else {
            if ctx.k.vfs().is_dir(&src) {
                ctx.err(&format!("{}: {} is a directory -- ignored\n", name, f));
                status = 1;
                continue;
            }
            let gz = gzip_bytes(&data, level);
            if to_stdout {
                ctx.out_bytes(&gz);
                continue;
            }
            if src.ends_with(&sfx) && !force {
                ctx.err(&format!("{}: {} already has {} suffix -- unchanged\n", name, f, sfx));
                status = 1;
                continue;
            }
            let dst = format!("{}{}", src, sfx);
            if ctx.k.vfs().exists(&dst) && !force {
                ctx.err(&format!("{}: {} already exists\n", name, path::basename(&dst)));
                status = 1;
                continue;
            }
            let r = ctx.k.with_vfs(|v| {
                v.write_file(&dst, &gz, WriteOpts::overwrite())?;
                if !keep {
                    v.unlink(&src)?;
                }
                Ok(())
            });
            if let Err(e) = r {
                ctx.err(&format!("{}: {}: {}\n", name, f, errno_msg(e)));
                status = 1;
            } else if verbose {
                let pct = if data.is_empty() { 0.0 } else { 100.0 - gz.len() as f64 * 100.0 / data.len() as f64 };
                ctx.err(&format!("{}:\t{:.1}% -- replaced with {}{}\n", f, pct, f, sfx));
            }
        }
    }
    status
}

// ---------------------------------------------------------------------------
// tar
// ---------------------------------------------------------------------------

fn octal(field: &mut [u8], v: u64) {
    let s = format!("{:0w$o}", v, w = field.len() - 1);
    let b = s.as_bytes();
    let n = field.len() - 1;
    let start = b.len().saturating_sub(n);
    field[..n].copy_from_slice(&b[start..]);
    field[n] = 0;
}

fn tar_header(name: &str, kind: u8, mode: u32, size: u64, mtime: u64, link: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let mut name_field = name.to_string();
    let mut prefix = String::new();
    if name.len() > 100 {
        // try a ustar prefix split, otherwise emit a GNU long-name record
        let split = name
            .char_indices()
            .filter(|(i, c)| *c == '/' && *i <= 155 && name.len() - i - 1 <= 100)
            .map(|(i, _)| i)
            .next();
        match split {
            Some(i) => {
                prefix = name[..i].to_string();
                name_field = name[i + 1..].to_string();
            }
            None => {
                let mut data = name.as_bytes().to_vec();
                data.push(0);
                out.extend(tar_header("././@LongLink", b'L', 0o644, data.len() as u64, 0, ""));
                out.extend(&data);
                out.resize(out.len().div_ceil(512) * 512, 0);
                name_field = name[..100].to_string();
            }
        }
    }
    let mut h = [0u8; 512];
    let nb = name_field.as_bytes();
    h[..nb.len().min(100)].copy_from_slice(&nb[..nb.len().min(100)]);
    octal(&mut h[100..108], mode as u64 & 0o7777);
    octal(&mut h[108..116], 1000);
    octal(&mut h[116..124], 1000);
    octal(&mut h[124..136], size);
    octal(&mut h[136..148], mtime);
    h[148..156].copy_from_slice(b"        ");
    h[156] = kind;
    let lb = link.as_bytes();
    h[157..157 + lb.len().min(100)].copy_from_slice(&lb[..lb.len().min(100)]);
    h[257..263].copy_from_slice(b"ustar\0");
    h[263..265].copy_from_slice(b"00");
    h[265..269].copy_from_slice(b"user");
    h[297..301].copy_from_slice(b"user");
    let pb = prefix.as_bytes();
    h[345..345 + pb.len().min(155)].copy_from_slice(&pb[..pb.len().min(155)]);
    let sum: u32 = h.iter().map(|b| *b as u32).sum();
    let s = format!("{:06o}\0 ", sum);
    h[148..156].copy_from_slice(s.as_bytes());
    out.extend_from_slice(&h);
    out
}

fn kind_char(k: u8) -> char {
    match k {
        b'5' => 'd',
        b'2' => 'l',
        b'1' => 'h',
        _ => '-',
    }
}

fn perm_string(mode: u32) -> String {
    let mut s = String::new();
    for shift in [6, 3, 0] {
        let m = (mode >> shift) & 7;
        s.push(if m & 4 != 0 { 'r' } else { '-' });
        s.push(if m & 2 != 0 { 'w' } else { '-' });
        s.push(if m & 1 != 0 { 'x' } else { '-' });
    }
    s
}

fn glob_any(pats: &[String], p: &str) -> bool {
    pats.iter().any(|pat| crate::vfs::glob_match(pat, p) || crate::vfs::glob_match(pat, &path::basename(p)))
}

pub async fn tar(ctx: Ctx) -> i32 {
    // Old-style bundled first argument: `tar xzf file.tgz` == `tar -xzf file.tgz`.
    let mut argv = ctx.argv[1..].to_vec();
    if let Some(first) = argv.first() {
        if !first.starts_with('-') && first.chars().all(|c| "cxtrufvzjJOpaPC".contains(c)) {
            argv[0] = format!("-{}", first);
        }
    }
    let o = match super::Opts::parse(
        &argv,
        "cxtruvzjJOpaPkhC:f:",
        &["file", "directory", "strip-components", "exclude", "transform", "owner", "group", "mode", "mtime"],
    ) {
        Ok(o) => o,
        Err(e) => {
            ctx.err(&format!("tar: {}\n", e));
            return 2;
        }
    };
    let create = o.has(&["c", "create"]);
    let extract = o.has(&["x", "extract", "get"]);
    let list = o.has(&["t", "list"]);
    let append = o.has(&["r", "append", "u", "update"]);
    let verbose = o.has(&["v", "verbose"]);
    let to_stdout = o.has(&["O", "to-stdout"]);
    let keep_old = o.has(&["k", "keep-old-files"]);
    let file = o.val(&["f", "file"]).map(String::from);
    let dir = o.val(&["C", "directory"]).map(|d| ctx.abs(d)).unwrap_or_else(|| ctx.cwd.clone());
    let strip: usize = o.val(&["strip-components"]).and_then(|v| v.parse().ok()).unwrap_or(0);
    let excludes: Vec<String> = o.vals(&["exclude"]).into_iter().map(String::from).collect();
    let gz = o.has(&["z", "gzip", "gunzip", "ungzip"])
        || (create
            && file.as_deref().map(|f| f.ends_with(".gz") || f.ends_with(".tgz")).unwrap_or(false)
            && o.has(&["a", "auto-compress"]));
    if o.has(&["j", "J", "bzip2", "xz"]) {
        ctx.err("tar: bzip2/xz compression is not supported\n");
        return 2;
    }
    if [create, extract, list, append].iter().filter(|x| **x).count() != 1 {
        ctx.err("tar: You must specify one of the '-ctxru' options\n");
        return 2;
    }
    if create || append {
        if o.ops.is_empty() {
            ctx.err("tar: Cowardly refusing to create an empty archive\n");
            return 2;
        }
        let mtime = (ctx.k.host().now() / 1000.0) as u64;
        let mut ar = Vec::new();
        let mut status = 0;
        let mut out_names = String::new();
        for op in &o.ops {
            let root = path::resolve(&dir, op);
            let vfs = ctx.k.vfs();
            if !vfs.exists(&root) && vfs.lstat(&root).is_err() {
                ctx.err(&format!("tar: {}: Cannot stat: No such file or directory\n", op));
                status = 2;
                continue;
            }
            let mut paths: Vec<(String, FileType)> = Vec::new();
            let ft = vfs.lstat(&root).map(|s| s.file_type).unwrap_or(FileType::File);
            paths.push((root.clone(), ft));
            if ft == FileType::Dir {
                let _ = vfs.walk_tree(&root, &mut |p, ft| {
                    if p != root {
                        paths.push((p.to_string(), ft));
                    }
                });
            }
            for (p, ft) in paths {
                let rel = if p == root {
                    op.trim_end_matches('/').to_string()
                } else {
                    format!("{}{}", op.trim_end_matches('/'), &p[root.len()..])
                };
                let rel = rel.trim_start_matches('/').to_string();
                if glob_any(&excludes, &rel) {
                    continue;
                }
                let st = vfs.lstat(&p);
                let mode = st.as_ref().map(|s| s.mode).unwrap_or(0o644);
                let mt = st.as_ref().map(|s| (s.mtime_ms / 1000.0) as u64).unwrap_or(mtime);
                match ft {
                    FileType::Dir => ar.extend(tar_header(&format!("{}/", rel), b'5', mode, 0, mt, "")),
                    FileType::Symlink => {
                        let target = vfs.readlink(&p).unwrap_or_default();
                        ar.extend(tar_header(&rel, b'2', mode, 0, mt, &target));
                    }
                    FileType::File => {
                        let data = vfs.read_file(&p).map(|d| d.to_vec()).unwrap_or_default();
                        ar.extend(tar_header(&rel, b'0', mode, data.len() as u64, mt, ""));
                        ar.extend(&data);
                        ar.resize(ar.len().div_ceil(512) * 512, 0);
                    }
                }
                if verbose {
                    out_names.push_str(&format!("{}{}\n", rel, if ft == FileType::Dir { "/" } else { "" }));
                }
            }
        }
        // two zero blocks terminate the archive; pad to a 10240-byte record
        ar.extend([0u8; 1024]);
        ar.resize(ar.len().div_ceil(10240) * 10240, 0);
        if append {
            if let Some(f) = &file {
                let existing = ctx.k.vfs().read_file(&ctx.abs(f)).map(|d| d.to_vec()).unwrap_or_default();
                if let Ok(entries) = untar::untar(&existing) {
                    // find the end of the last entry and splice the new members in
                    let end = entries.iter().map(|e| e.data.end.div_ceil(512) * 512).max().unwrap_or(0);
                    let mut merged = existing[..end.min(existing.len())].to_vec();
                    merged.extend(ar);
                    ar = merged;
                    ar.resize(ar.len().div_ceil(10240) * 10240, 0);
                }
            }
        }
        let bytes = if gz { gzip_bytes(&ar, 6) } else { ar };
        // verbose listing goes to stderr when the archive itself is written to stdout
        let to_out = file.as_deref().map(|f| f == "-").unwrap_or(true);
        if verbose {
            if to_out {
                ctx.err(&out_names);
            } else {
                ctx.out(&out_names);
            }
        }
        match file.as_deref() {
            None | Some("-") => ctx.out_bytes(&bytes),
            Some(f) => {
                if let Err(e) = ctx.k.with_vfs(|v| v.write_file(&ctx.abs(f), &bytes, WriteOpts::overwrite())) {
                    ctx.err(&format!("tar: {}: Cannot open: {}\n", f, errno_msg(e)));
                    return 2;
                }
            }
        }
        return status;
    }
    // extract / list
    let raw = match read_input(&ctx, file.as_deref()).await {
        Ok(d) => d,
        Err(e) => {
            ctx.err(&format!("tar: {}: Cannot open\n", e));
            return 2;
        }
    };
    let data = if untar::is_gzip(&raw) {
        match untar::gunzip(&raw) {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("tar: {}\n", e));
                return 2;
            }
        }
    } else {
        raw
    };
    let entries = match untar::untar(&data) {
        Ok(e) => e,
        Err(e) => {
            ctx.err(&format!("tar: {}\n", e));
            return 2;
        }
    };
    let wanted: Vec<String> = o.ops.iter().map(|s| s.trim_end_matches('/').to_string()).collect();
    let mut out = String::new();
    let mut status = 0;
    for e in &entries {
        let p = e.path.trim_start_matches("./").trim_start_matches('/');
        if p.is_empty() {
            continue;
        }
        if !wanted.is_empty()
            && !wanted.iter().any(|w| {
                p.trim_end_matches('/') == w || p.starts_with(&format!("{}/", w)) || crate::vfs::glob_match(w, p)
            })
        {
            continue;
        }
        if glob_any(&excludes, p) {
            continue;
        }
        if list {
            if verbose {
                let size = e.data.len();
                out.push_str(&format!(
                    "{}{} user/user {:>8} {}{}\n",
                    kind_char(e.kind),
                    perm_string(e.mode),
                    size,
                    p,
                    if e.kind == b'2' { format!(" -> {}", e.link) } else { String::new() }
                ));
            } else {
                out.push_str(p);
                out.push('\n');
            }
            continue;
        }
        let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() <= strip || parts.contains(&"..") {
            continue;
        }
        let rel = parts[strip..].join("/");
        let dst = path::join(&dir, &rel);
        if verbose {
            if to_stdout {
                ctx.err(&format!("{}\n", p));
            } else {
                out.push_str(p);
                out.push('\n');
            }
        }
        let body = &data[e.data.clone()];
        if to_stdout {
            if e.kind == b'0' || e.kind == b'7' {
                ctx.out_bytes(body);
            }
            continue;
        }
        let r = ctx.k.with_vfs(|v| -> Result<(), crate::errno::Errno> {
            match e.kind {
                b'5' => {
                    v.mkdir(&dst, true)?;
                }
                b'2' => {
                    v.mkdir(&path::dirname(&dst), true)?;
                    let _ = v.unlink(&dst);
                    v.symlink(&e.link, &dst)?;
                }
                b'1' => {
                    v.mkdir(&path::dirname(&dst), true)?;
                    let target = path::join(&dir, e.link.trim_start_matches("./"));
                    let _ = v.unlink(&dst);
                    v.link(&target, &dst)?;
                }
                b'0' | b'7' => {
                    v.mkdir(&path::dirname(&dst), true)?;
                    if keep_old && v.exists(&dst) {
                        return Err(crate::errno::Errno::EEXIST);
                    }
                    v.write_file(&dst, body, WriteOpts::overwrite())?;
                    v.chmod(&dst, e.mode & 0o7777)?;
                }
                _ => {}
            }
            Ok(())
        });
        if let Err(err) = r {
            ctx.err(&format!("tar: {}: Cannot open: {}\n", rel, errno_msg(err)));
            status = 2;
        }
    }
    ctx.out(&out);
    status
}

// ---------------------------------------------------------------------------
// unzip
// ---------------------------------------------------------------------------

struct ZipEntry {
    name: String,
    method: u16,
    csize: usize,
    usize_: usize,
    offset: usize,
    crc: u32,
    mode: u32,
    time: (u16, u16),
}

fn u16le(d: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([d[i], d[i + 1]])
}
fn u32le(d: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([d[i], d[i + 1], d[i + 2], d[i + 3]])
}

fn zip_entries(d: &[u8]) -> Result<Vec<ZipEntry>, String> {
    if d.len() < 22 {
        return Err("not a zipfile".into());
    }
    let eocd = (0..=d.len() - 22)
        .rev()
        .find(|&i| u32le(d, i) == 0x0605_4b50)
        .ok_or("End-of-central-directory signature not found")?;
    let count = u16le(d, eocd + 10) as usize;
    let mut p = u32le(d, eocd + 16) as usize;
    let mut v = Vec::new();
    for _ in 0..count {
        if p + 46 > d.len() || u32le(d, p) != 0x0201_4b50 {
            return Err("bad central directory".into());
        }
        let method = u16le(d, p + 10);
        let time = (u16le(d, p + 12), u16le(d, p + 14));
        let crc = u32le(d, p + 16);
        let csize = u32le(d, p + 20) as usize;
        let usize_ = u32le(d, p + 24) as usize;
        let nlen = u16le(d, p + 28) as usize;
        let xlen = u16le(d, p + 30) as usize;
        let clen = u16le(d, p + 32) as usize;
        let ext_attr = u32le(d, p + 38);
        let offset = u32le(d, p + 42) as usize;
        let name = String::from_utf8_lossy(&d[p + 46..(p + 46 + nlen).min(d.len())]).into_owned();
        let mode = ext_attr >> 16;
        v.push(ZipEntry { name, method, csize, usize_, offset, crc, mode, time });
        p += 46 + nlen + xlen + clen;
    }
    Ok(v)
}

fn zip_data(d: &[u8], e: &ZipEntry) -> Result<Vec<u8>, String> {
    let p = e.offset;
    if p + 30 > d.len() || u32le(d, p) != 0x0403_4b50 {
        return Err("bad local header".into());
    }
    let start = p + 30 + u16le(d, p + 26) as usize + u16le(d, p + 28) as usize;
    let raw = d.get(start..start + e.csize).ok_or("truncated entry")?;
    let out = match e.method {
        0 => raw.to_vec(),
        8 => {
            let mut out = Vec::with_capacity(e.usize_);
            flate2::read::DeflateDecoder::new(raw).read_to_end(&mut out).map_err(|e| e.to_string())?;
            out
        }
        m => return Err(format!("unsupported compression method {}", m)),
    };
    if super::text::crc32(&out) != e.crc {
        return Err("bad CRC".into());
    }
    Ok(out)
}

pub async fn unzip(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "lvopnqd:x:", &[]);
    let Some(zip) = o.ops.first() else {
        ctx.err("Usage: unzip [-lnopq] FILE[.zip] [FILE]... [-x FILE]... [-d DIR]\n");
        return 1;
    };
    let mut zpath = ctx.abs(zip);
    if !ctx.k.vfs().is_file(&zpath) && ctx.k.vfs().is_file(&format!("{}.zip", zpath)) {
        zpath.push_str(".zip");
    }
    let data = match ctx.k.vfs().read_file(&zpath) {
        Ok(d) => d.to_vec(),
        Err(_) => {
            ctx.err(&format!("unzip: cannot find or open {}\n", zip));
            return 9;
        }
    };
    let entries = match zip_entries(&data) {
        Ok(e) => e,
        Err(e) => {
            ctx.err(&format!("unzip: {}: {}\n", zip, e));
            return 9;
        }
    };
    let wanted = &o.ops[1..];
    let excluded: Vec<&str> = o.vals(&["x"]);
    let sel = |n: &str| {
        (wanted.is_empty() || wanted.iter().any(|w| crate::vfs::glob_match(w, n)))
            && !excluded.iter().any(|x| crate::vfs::glob_match(x, n))
    };
    let quiet = o.has(&["q"]);
    if o.has(&["l", "v"]) {
        let mut out = String::from("  Length      Date    Time    Name\n---------  ---------- -----   ----\n");
        let (mut total, mut n) = (0, 0);
        for e in entries.iter().filter(|e| sel(&e.name)) {
            let (t, d) = e.time;
            out.push_str(&format!(
                "{:>9}  {:04}-{:02}-{:02} {:02}:{:02}   {}\n",
                e.usize_,
                1980 + (d >> 9),
                (d >> 5) & 15,
                d & 31,
                t >> 11,
                (t >> 5) & 63,
                e.name
            ));
            total += e.usize_;
            n += 1;
        }
        out.push_str(&format!(
            "---------                     -------\n{:>9}                     {} file{}\n",
            total,
            n,
            if n == 1 { "" } else { "s" }
        ));
        ctx.out(&out);
        return 0;
    }
    let dir = o.val(&["d"]).map(|d| ctx.abs(d)).unwrap_or_else(|| ctx.cwd.clone());
    if !o.has(&["p"]) && !quiet {
        ctx.out(&format!("Archive:  {}\n", zip));
    }
    let mut status = 0;
    for e in entries.iter().filter(|e| sel(&e.name)) {
        if e.name.split('/').any(|s| s == "..") {
            continue;
        }
        let dst = path::join(&dir, &e.name);
        if e.name.ends_with('/') {
            if !o.has(&["p"]) {
                let _ = ctx.k.with_vfs(|v| v.mkdir(&dst, true));
                if !quiet {
                    ctx.out(&format!(
                        "   creating: {}\n",
                        path::join(o.val(&["d"]).unwrap_or(""), &e.name).trim_start_matches('/')
                    ));
                }
            }
            continue;
        }
        let body = match zip_data(&data, e) {
            Ok(b) => b,
            Err(err) => {
                ctx.err(&format!("unzip: {}: {}\n", e.name, err));
                status = 2;
                continue;
            }
        };
        if o.has(&["p"]) {
            ctx.out_bytes(&body);
            continue;
        }
        // non-interactive: existing files are overwritten unless -n is given
        if o.has(&["n"]) && !o.has(&["o"]) && ctx.k.vfs().exists(&dst) {
            continue;
        }
        let mode = if e.mode & 0o777 != 0 { e.mode & 0o7777 } else { 0o644 };
        let r = ctx.k.with_vfs(|v| {
            v.mkdir(&path::dirname(&dst), true)?;
            v.write_file(&dst, &body, WriteOpts::overwrite())?;
            v.chmod(&dst, mode)
        });
        match r {
            Ok(()) if !quiet => ctx.out(&format!(
                "  inflating: {}\n",
                path::join(o.val(&["d"]).unwrap_or(""), &e.name).trim_start_matches('/')
            )),
            Ok(()) => {}
            Err(err) => {
                ctx.err(&format!("unzip: {}: {}\n", e.name, errno_msg(err)));
                status = 2;
            }
        }
    }
    status
}
