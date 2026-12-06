//! Text-processing applets.

use super::{bre_to_ere, lines, opts_or_exit, read_input, read_inputs, Rng};
use crate::kernel::Ctx;
use std::cmp::Ordering;
use std::collections::HashMap;

fn join_lines(v: &[String]) -> String {
    let mut s = String::new();
    for l in v {
        s.push_str(l);
        s.push('\n');
    }
    s
}

// ---------------------------------------------------------------------------
// tac / nl / fold / expand / unexpand
// ---------------------------------------------------------------------------

pub async fn tac(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "");
    let mut status = 0;
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops };
    for op in &ops {
        match read_input(&ctx, Some(op)).await {
            Ok(d) => {
                let mut ls = lines(&d);
                ls.reverse();
                ctx.out(&join_lines(&ls));
            }
            Err(e) => {
                ctx.err(&format!("tac: {}\n", e));
                status = 1;
            }
        }
    }
    status
}

pub async fn nl(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "b:n:w:s:v:i:");
    let style = o.val(&["b"]).unwrap_or("t").to_string();
    let fmt = o.val(&["n"]).unwrap_or("rn").to_string();
    let width: usize = o.val(&["w"]).and_then(|v| v.parse().ok()).unwrap_or(6);
    let sep = o.val(&["s"]).unwrap_or("\t").to_string();
    let mut n: i64 = o.val(&["v"]).and_then(|v| v.parse().ok()).unwrap_or(1);
    let incr: i64 = o.val(&["i"]).and_then(|v| v.parse().ok()).unwrap_or(1);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let re = style.strip_prefix('p').and_then(|p| regex_lite::Regex::new(&bre_to_ere(p)).ok());
    let mut out = String::new();
    for l in lines(&data) {
        let number = match style.as_str() {
            "a" => true,
            "n" => false,
            _ if re.is_some() => re.as_ref().unwrap().is_match(&l),
            _ => !l.is_empty(),
        };
        if number {
            let num = match fmt.as_str() {
                "ln" => format!("{:<w$}", n, w = width),
                "rz" => format!("{:0>w$}", n, w = width),
                _ => format!("{:>w$}", n, w = width),
            };
            out.push_str(&num);
            out.push_str(&sep);
            n += incr;
        } else {
            out.push_str(&" ".repeat(width + sep.len()));
        }
        out.push_str(&l);
        out.push('\n');
    }
    ctx.out(&out);
    bad as i32
}

pub async fn fold(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "w:sb#", &["width"]);
    let width: usize = o.val(&["w", "width", "#"]).and_then(|v| v.parse().ok()).filter(|w| *w > 0).unwrap_or(80);
    let spaces = o.has(&["s", "spaces"]);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let text = String::from_utf8_lossy(&data);
    let mut out = String::new();
    for seg in text.split_inclusive('\n') {
        let (line, nl) = match seg.strip_suffix('\n') {
            Some(l) => (l, true),
            None => (seg, false),
        };
        let mut cur: Vec<char> = Vec::new();
        for c in line.chars() {
            if cur.len() >= width {
                let mut cut = cur.len();
                if spaces {
                    if let Some(p) = cur.iter().rposition(|c| *c == ' ' || *c == '\t') {
                        cut = p + 1;
                    }
                }
                let rest = cur.split_off(cut);
                out.extend(cur.iter());
                out.push('\n');
                cur = rest;
            }
            cur.push(c);
        }
        out.extend(cur.iter());
        if nl {
            out.push('\n');
        }
    }
    ctx.out(&out);
    bad as i32
}

fn tab_stops(spec: Option<&str>) -> Vec<usize> {
    spec.map(|s| s.split([',', ' ']).filter_map(|x| x.parse().ok()).collect()).unwrap_or_else(|| vec![8])
}

fn next_stop(stops: &[usize], col: usize) -> usize {
    if stops.len() == 1 {
        let t = stops[0].max(1);
        return (col / t + 1) * t;
    }
    stops.iter().copied().find(|s| *s > col).unwrap_or(col + 1)
}

pub async fn expand(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "t:i#", &["tabs"]);
    let stops = tab_stops(o.val(&["t", "tabs", "#"]));
    let initial = o.has(&["i", "initial"]);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let mut out = String::new();
    for l in lines(&data) {
        let mut col = 0;
        let mut leading = true;
        for c in l.chars() {
            if c == '\t' && (leading || !initial) {
                let n = next_stop(&stops, col);
                out.push_str(&" ".repeat(n - col));
                col = n;
                continue;
            }
            if c != ' ' && c != '\t' {
                leading = false;
            }
            out.push(c);
            col += 1;
        }
        out.push('\n');
    }
    ctx.out(&out);
    bad as i32
}

pub async fn unexpand(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "t:af", &["tabs"]);
    let t: usize = o.val(&["t", "tabs"]).and_then(|v| v.parse().ok()).unwrap_or(8).max(1);
    let all = o.has(&["a", "all"]) || o.has(&["t", "tabs"]);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let mut out = String::new();
    for l in lines(&data) {
        // expand first, then re-tab whole tab-stop blocks of blanks
        let mut exp: Vec<char> = Vec::new();
        for c in l.chars() {
            if c == '\t' {
                let n = (exp.len() / t + 1) * t;
                exp.resize(n, ' ');
            } else {
                exp.push(c);
            }
        }
        let lead = exp.iter().take_while(|c| **c == ' ').count();
        let limit = if all { exp.len() } else { lead };
        let mut res = String::new();
        let mut i = 0;
        while i < exp.len() {
            let block_end = ((i / t) + 1) * t;
            if block_end <= limit && block_end <= exp.len() {
                let block = &exp[i..block_end];
                let trailing = block.iter().rev().take_while(|c| **c == ' ').count();
                if trailing >= 2 || (trailing == 1 && block.len() == 1 && i < lead) {
                    res.extend(&block[..block.len() - trailing]);
                    res.push('\t');
                } else {
                    res.extend(block);
                }
                i = block_end;
            } else {
                res.extend(&exp[i..]);
                break;
            }
        }
        out.push_str(&res);
        out.push('\n');
    }
    ctx.out(&out);
    bad as i32
}

// ---------------------------------------------------------------------------
// paste / comm / join
// ---------------------------------------------------------------------------

pub async fn paste(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "d:s", &["delimiters"]);
    let delims: Vec<char> = {
        let d = crate::shell::unescape(o.val(&["d", "delimiters"]).unwrap_or("\t"));
        let v: Vec<char> = d.chars().collect();
        if v.is_empty() {
            vec!['\0']
        } else {
            v
        }
    };
    let push_delim = |s: &mut String, i: usize| {
        let d = delims[i % delims.len()];
        if d != '\0' {
            s.push(d);
        }
    };
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let mut files = Vec::new();
    let mut stdin_cache: Option<Vec<String>> = None;
    for op in &ops {
        if op == "-" {
            if stdin_cache.is_none() {
                stdin_cache = Some(lines(&ctx.read_all().await));
                files.push(stdin_cache.clone().unwrap());
            } else {
                files.push(Vec::new());
            }
            continue;
        }
        match read_input(&ctx, Some(op)).await {
            Ok(d) => files.push(lines(&d)),
            Err(e) => {
                ctx.err(&format!("paste: {}\n", e));
                return 1;
            }
        }
    }
    let mut out = String::new();
    if o.has(&["s", "serial"]) {
        for f in &files {
            for (i, l) in f.iter().enumerate() {
                if i > 0 {
                    push_delim(&mut out, i - 1);
                }
                out.push_str(l);
            }
            out.push('\n');
        }
    } else {
        // multiple `-` operands share stdin, taking lines round-robin
        let dash_count = ops.iter().filter(|o| *o == "-").count();
        if dash_count > 1 {
            let src = stdin_cache.unwrap_or_default();
            let mut it = src.into_iter();
            let mut idx = 0;
            for (k, op) in ops.iter().enumerate() {
                if op == "-" {
                    files[k] = Vec::new();
                }
            }
            'outer: loop {
                for (k, op) in ops.iter().enumerate() {
                    if op == "-" {
                        match it.next() {
                            Some(l) => files[k].push(l),
                            None if k == 0 || idx == 0 => break 'outer,
                            None => files[k].push(String::new()),
                        }
                    }
                }
                idx += 1;
            }
        }
        let n = files.iter().map(|f| f.len()).max().unwrap_or(0);
        for row in 0..n {
            for (i, f) in files.iter().enumerate() {
                if i > 0 {
                    push_delim(&mut out, i - 1);
                }
                if let Some(l) = f.get(row) {
                    out.push_str(l);
                }
            }
            out.push('\n');
        }
    }
    ctx.out(&out);
    0
}

pub async fn comm(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "123i");
    if o.ops.len() != 2 {
        ctx.err("comm: usage: comm [-123] FILE1 FILE2\n");
        return 1;
    }
    let mut ins = Vec::new();
    for op in &o.ops {
        match read_input(&ctx, Some(op)).await {
            Ok(d) => ins.push(lines(&d)),
            Err(e) => {
                ctx.err(&format!("comm: {}\n", e));
                return 1;
            }
        }
    }
    let ci = o.has(&["i"]);
    let (a, b) = (&ins[0], &ins[1]);
    let show = [!o.has(&["1"]), !o.has(&["2"]), !o.has(&["3"])];
    let col = |n: usize| -> String { (0..n).filter(|i| show[*i]).map(|_| "\t").collect() };
    let mut out = String::new();
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        let ord = match (a.get(i), b.get(j)) {
            (Some(x), Some(y)) if ci => x.to_lowercase().cmp(&y.to_lowercase()),
            (Some(x), Some(y)) => x.cmp(y),
            (Some(_), None) => Ordering::Less,
            _ => Ordering::Greater,
        };
        match ord {
            Ordering::Less => {
                if show[0] {
                    out.push_str(&format!("{}\n", a[i]));
                }
                i += 1;
            }
            Ordering::Greater => {
                if show[1] {
                    out.push_str(&format!("{}{}\n", col(1), b[j]));
                }
                j += 1;
            }
            Ordering::Equal => {
                if show[2] {
                    out.push_str(&format!("{}{}\n", col(2), a[i]));
                }
                i += 1;
                j += 1;
            }
        }
    }
    ctx.out(&out);
    0
}

fn split_fields(l: &str, sep: Option<char>) -> Vec<String> {
    match sep {
        Some(c) => l.split(c).map(String::from).collect(),
        None => l.split_whitespace().map(String::from).collect(),
    }
}

pub async fn join(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "t:1:2:j:a:v:e:o:i");
    if o.ops.len() != 2 {
        ctx.err("join: usage: join [OPTION]... FILE1 FILE2\n");
        return 1;
    }
    let sep = o.val(&["t"]).and_then(|s| s.chars().next());
    let j = o.val(&["j"]).and_then(|v| v.parse::<usize>().ok());
    let f1 = o.val(&["1"]).and_then(|v| v.parse::<usize>().ok()).or(j).unwrap_or(1).max(1) - 1;
    let f2 = o.val(&["2"]).and_then(|v| v.parse::<usize>().ok()).or(j).unwrap_or(1).max(1) - 1;
    let unpaired: Vec<&str> = o.vals(&["a"]);
    let only: Vec<&str> = o.vals(&["v"]);
    let empty = o.val(&["e"]).map(String::from);
    let ci = o.has(&["i"]);
    let fmt: Option<Vec<(usize, usize)>> = o.val(&["o"]).filter(|s| *s != "auto").map(|s| {
        s.split([',', ' '])
            .filter_map(|p| {
                if p == "0" {
                    return Some((0, 0));
                }
                let (a, b) = p.split_once('.')?;
                Some((a.parse().ok()?, b.parse().ok()?))
            })
            .collect()
    });
    let mut ins = Vec::new();
    for op in &o.ops {
        match read_input(&ctx, Some(op)).await {
            Ok(d) => ins.push(lines(&d).iter().map(|l| split_fields(l, sep)).collect::<Vec<_>>()),
            Err(e) => {
                ctx.err(&format!("join: {}\n", e));
                return 1;
            }
        }
    }
    let osep = sep.map(|c| c.to_string()).unwrap_or_else(|| " ".into());
    let key = |r: &Vec<String>, f: usize| -> String {
        let k = r.get(f).cloned().unwrap_or_default();
        if ci {
            k.to_lowercase()
        } else {
            k
        }
    };
    let render = |a: Option<&Vec<String>>, b: Option<&Vec<String>>| -> String {
        let k = a
            .map(|r| r.get(f1).cloned().unwrap_or_default())
            .or_else(|| b.map(|r| r.get(f2).cloned().unwrap_or_default()))
            .unwrap_or_default();
        let mut parts = Vec::new();
        if let Some(spec) = &fmt {
            for (file, field) in spec {
                let v = match (file, a, b) {
                    (0, _, _) => Some(k.clone()),
                    (1, Some(r), _) => r.get(field.wrapping_sub(1)).cloned(),
                    (2, _, Some(r)) => r.get(field.wrapping_sub(1)).cloned(),
                    _ => None,
                };
                parts.push(v.or_else(|| empty.clone()).unwrap_or_default());
            }
        } else {
            parts.push(k);
            if let Some(r) = a {
                parts.extend(r.iter().enumerate().filter(|(i, _)| *i != f1).map(|(_, v)| v.clone()));
            }
            if let Some(r) = b {
                parts.extend(r.iter().enumerate().filter(|(i, _)| *i != f2).map(|(_, v)| v.clone()));
            }
        }
        parts.join(&osep) + "\n"
    };
    let (a, b) = (&ins[0], &ins[1]);
    let show_pairs = only.is_empty();
    let show_un = |n: &str| unpaired.contains(&n) || only.contains(&n);
    let mut out = String::new();
    let (mut i, mut jx) = (0, 0);
    while i < a.len() || jx < b.len() {
        let ord = match (a.get(i), b.get(jx)) {
            (Some(x), Some(y)) => key(x, f1).cmp(&key(y, f2)),
            (Some(_), None) => Ordering::Less,
            _ => Ordering::Greater,
        };
        match ord {
            Ordering::Less => {
                if show_un("1") {
                    out.push_str(&render(Some(&a[i]), None));
                }
                i += 1;
            }
            Ordering::Greater => {
                if show_un("2") {
                    out.push_str(&render(None, Some(&b[jx])));
                }
                jx += 1;
            }
            Ordering::Equal => {
                let k = key(&a[i], f1);
                let i_end = (i..a.len()).find(|&x| key(&a[x], f1) != k).unwrap_or(a.len());
                let j_end = (jx..b.len()).find(|&x| key(&b[x], f2) != k).unwrap_or(b.len());
                if show_pairs {
                    for ra in &a[i..i_end] {
                        for rb in &b[jx..j_end] {
                            out.push_str(&render(Some(ra), Some(rb)));
                        }
                    }
                }
                i = i_end;
                jx = j_end;
            }
        }
    }
    ctx.out(&out);
    0
}

// ---------------------------------------------------------------------------
// od / hexdump / xxd / strings / cmp
// ---------------------------------------------------------------------------

fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim();
    let (num, mult) = if let Some(h) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        return u64::from_str_radix(h, 16).ok();
    } else {
        let idx = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
        let m = match &s[idx..] {
            "" | "c" => 1,
            "w" => 2,
            "b" => 512,
            "k" | "K" | "KiB" => 1024,
            "kB" | "KB" => 1000,
            "M" | "MiB" => 1024 * 1024,
            "MB" => 1_000_000,
            "G" | "GiB" => 1 << 30,
            "GB" => 1_000_000_000,
            _ => return None,
        };
        (&s[..idx], m)
    };
    num.parse::<u64>().ok().map(|n| n * mult)
}

#[derive(Clone, Copy)]
enum OdType {
    Oct(usize),
    Hex(usize),
    Dec(usize),
    Unsigned(usize),
    Float(usize),
    Char,
    Named,
}

fn od_types(spec: &str) -> Option<Vec<OdType>> {
    let mut v = Vec::new();
    let cs: Vec<char> = spec.chars().collect();
    let mut i = 0;
    while i < cs.len() {
        let t = cs[i];
        i += 1;
        let mut num = String::new();
        while i < cs.len() && cs[i].is_ascii_digit() {
            num.push(cs[i]);
            i += 1;
        }
        let mut size: usize = num.parse().unwrap_or(0);
        if size == 0 && i < cs.len() {
            size = match cs[i] {
                'C' => 1,
                'S' => 2,
                'I' => 4,
                'L' => 8,
                'F' => 4,
                'D' => 8,
                _ => 0,
            };
            if size > 0 {
                i += 1;
            }
        }
        v.push(match t {
            'o' => OdType::Oct(if size == 0 { 2 } else { size }),
            'x' => OdType::Hex(if size == 0 { 2 } else { size }),
            'd' => OdType::Dec(if size == 0 { 4 } else { size }),
            'u' => OdType::Unsigned(if size == 0 { 4 } else { size }),
            'f' => OdType::Float(if size == 0 { 8 } else { size }),
            'c' => OdType::Char,
            'a' => OdType::Named,
            _ => return None,
        });
    }
    Some(v)
}

fn le_uint(b: &[u8]) -> u64 {
    let mut v = 0u64;
    for (i, x) in b.iter().enumerate() {
        v |= (*x as u64) << (8 * i);
    }
    v
}

fn od_field(t: OdType, chunk: &[u8]) -> Vec<String> {
    const NAMES: [&str; 33] = [
        "nul", "soh", "stx", "etx", "eot", "enq", "ack", "bel", "bs", "ht", "nl", "vt", "ff", "cr", "so", "si", "dle",
        "dc1", "dc2", "dc3", "dc4", "nak", "syn", "etb", "can", "em", "sub", "esc", "fs", "gs", "rs", "us", "sp",
    ];
    let size = match t {
        OdType::Oct(s) | OdType::Hex(s) | OdType::Dec(s) | OdType::Unsigned(s) | OdType::Float(s) => s,
        _ => 1,
    };
    let mut out = Vec::new();
    for w in chunk.chunks(size) {
        let mut buf = w.to_vec();
        buf.resize(size, 0);
        let u = le_uint(&buf);
        let bits = size * 8;
        let s = match t {
            OdType::Oct(_) => {
                let w = bits.div_ceil(3);
                format!("{:0w$o}", u, w = w)
            }
            OdType::Hex(_) => format!("{:0w$x}", u, w = size * 2),
            OdType::Unsigned(_) => {
                let w = format!("{}", if bits >= 64 { u64::MAX } else { (1u64 << bits) - 1 }).len();
                format!("{:>w$}", u, w = w)
            }
            OdType::Dec(_) => {
                let v = if bits >= 64 { u as i64 } else { ((u << (64 - bits)) as i64) >> (64 - bits) };
                let w = format!("{}", if bits >= 64 { i64::MIN } else { -(1i64 << (bits - 1)) }).len();
                format!("{:>w$}", v, w = w)
            }
            OdType::Float(_) => {
                if size == 4 {
                    format!("{:>15e}", f32::from_bits(u as u32))
                } else {
                    format!("{:>24e}", f64::from_bits(u))
                }
            }
            OdType::Char => {
                let b = buf[0];
                let s = match b {
                    0 => "\\0".to_string(),
                    7 => "\\a".into(),
                    8 => "\\b".into(),
                    9 => "\\t".into(),
                    10 => "\\n".into(),
                    11 => "\\v".into(),
                    12 => "\\f".into(),
                    13 => "\\r".into(),
                    0x20..=0x7e => (b as char).to_string(),
                    _ => format!("{:03o}", b),
                };
                format!("{:>3}", s)
            }
            OdType::Named => {
                let b = buf[0] & 0x7f;
                let s = match b {
                    0..=32 => NAMES[b as usize].to_string(),
                    127 => "del".into(),
                    _ => (b as char).to_string(),
                };
                format!("{:>3}", s)
            }
        };
        out.push(s);
    }
    out
}

pub async fn od(ctx: Ctx) -> i32 {
    let o =
        opts_or_exit!(ctx, "A:t:j:N:w:vbcdxoaisl", &["format", "address-radix", "skip-bytes", "read-bytes", "width"]);
    let mut types = Vec::new();
    for (k, v) in &o.opts {
        let t = match k.as_str() {
            "t" | "format" => match od_types(v.as_deref().unwrap_or("")) {
                Some(t) => t,
                None => {
                    ctx.err(&format!("od: invalid type string '{}'\n", v.as_deref().unwrap_or("")));
                    return 1;
                }
            },
            "b" => vec![OdType::Oct(1)],
            "c" => vec![OdType::Char],
            "a" => vec![OdType::Named],
            "d" => vec![OdType::Unsigned(2)],
            "o" => vec![OdType::Oct(2)],
            "x" => vec![OdType::Hex(2)],
            "i" => vec![OdType::Dec(4)],
            "s" => vec![OdType::Dec(2)],
            "l" => vec![OdType::Dec(8)],
            _ => continue,
        };
        types.extend(t);
    }
    if types.is_empty() {
        types.push(OdType::Oct(2));
    }
    let radix = o.val(&["A", "address-radix"]).unwrap_or("o").chars().next().unwrap_or('o');
    let (mut data, bad) = read_inputs(&ctx, &o.ops).await;
    let skip = o.val(&["j", "skip-bytes"]).and_then(parse_size).unwrap_or(0) as usize;
    data.drain(..skip.min(data.len()));
    if let Some(n) = o.val(&["N", "read-bytes"]).and_then(parse_size) {
        data.truncate(n as usize);
    }
    let width = o.val(&["w", "width"]).and_then(|v| v.parse().ok()).unwrap_or(16usize).max(1);
    let addr = |a: usize| -> String {
        match radix {
            'd' => format!("{:07}", a),
            'x' => format!("{:06x}", a),
            'n' => String::new(),
            _ => format!("{:07o}", a),
        }
    };
    // column width per type: widest field among the types, scaled by bytes per element
    let elem_w = |t: OdType| -> (usize, usize) {
        let (size, w) = match t {
            OdType::Oct(s) => (s, (s * 8).div_ceil(3)),
            OdType::Hex(s) => (s, s * 2),
            OdType::Dec(s) => (s, format!("{}", if s >= 8 { i64::MIN } else { -(1i64 << (s * 8 - 1)) }).len()),
            OdType::Unsigned(s) => (s, format!("{}", if s >= 8 { u64::MAX } else { (1u64 << (s * 8)) - 1 }).len()),
            OdType::Float(s) => (s, if s == 4 { 15 } else { 24 }),
            _ => (1, 3),
        };
        (size, w)
    };
    let per_byte = types
        .iter()
        .map(|t| {
            let (s, w) = elem_w(*t);
            (w + 1) as f64 / s as f64
        })
        .fold(0.0, f64::max);
    let mut out = String::new();
    let mut prev: Option<&[u8]> = None;
    let mut starred = false;
    let mut off = 0;
    while off < data.len() {
        let chunk = &data[off..(off + width).min(data.len())];
        if !o.has(&["v"]) && prev == Some(chunk) && chunk.len() == width {
            if !starred {
                out.push_str("*\n");
                starred = true;
            }
            off += width;
            continue;
        }
        starred = false;
        prev = Some(chunk);
        for (ti, t) in types.iter().enumerate() {
            out.push_str(&if ti == 0 { addr(off) } else { " ".repeat(addr(0).len()) });
            let (size, _) = elem_w(*t);
            let colw = (per_byte * size as f64).round() as usize;
            for f in od_field(*t, chunk) {
                out.push_str(&format!("{:>w$}", f, w = colw));
            }
            out.push('\n');
        }
        off += width;
    }
    if radix != 'n' {
        out.push_str(&addr(data.len()));
        out.push('\n');
    }
    ctx.out(&out);
    bad as i32
}

fn printable(b: u8) -> char {
    if (0x20..0x7f).contains(&b) {
        b as char
    } else {
        '.'
    }
}

pub async fn hexdump(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "Cn:s:vbcdox");
    let canonical = o.has(&["C"]) || ctx.name() == "hd";
    let (mut data, bad) = read_inputs(&ctx, &o.ops).await;
    let skip = o.val(&["s"]).and_then(parse_size).unwrap_or(0) as usize;
    data.drain(..skip.min(data.len()));
    if let Some(n) = o.val(&["n"]).and_then(parse_size) {
        data.truncate(n as usize);
    }
    let mut out = String::new();
    let mut prev: Option<&[u8]> = None;
    let mut starred = false;
    let mut off = 0;
    while off < data.len() {
        let chunk = &data[off..(off + 16).min(data.len())];
        if !o.has(&["v"]) && prev == Some(chunk) && chunk.len() == 16 {
            if !starred {
                out.push_str("*\n");
                starred = true;
            }
            off += 16;
            continue;
        }
        starred = false;
        prev = Some(chunk);
        let a = off + skip;
        if canonical {
            let mut hexs = String::new();
            for i in 0..16 {
                if i == 8 {
                    hexs.push(' ');
                }
                match chunk.get(i) {
                    Some(b) => hexs.push_str(&format!(" {:02x}", b)),
                    None => hexs.push_str("   "),
                }
            }
            let asc: String = chunk.iter().map(|b| printable(*b)).collect();
            out.push_str(&format!("{:08x} {}  |{}|\n", a, hexs, asc));
        } else if o.has(&["c"]) || o.has(&["b"]) {
            let fields = od_field(if o.has(&["c"]) { OdType::Char } else { OdType::Oct(1) }, chunk);
            out.push_str(&format!("{:07x}", a));
            for f in fields {
                out.push_str(&format!(" {:>3}", f.trim_start()));
            }
            out.push('\n');
        } else {
            out.push_str(&format!("{:07x}", a));
            for w in chunk.chunks(2) {
                let v = w[0] as u16 | (*w.get(1).unwrap_or(&0) as u16) << 8;
                if o.has(&["d"]) {
                    out.push_str(&format!("   {:05}", v));
                } else if o.has(&["o"]) {
                    out.push_str(&format!("  {:06o}", v));
                } else {
                    out.push_str(&format!(" {:04x}", v));
                }
            }
            out.push('\n');
        }
        off += 16;
    }
    if !data.is_empty() || canonical {
        out.push_str(&if canonical {
            format!("{:08x}\n", data.len() + skip)
        } else {
            format!("{:07x}\n", data.len() + skip)
        });
    }
    ctx.out(&out);
    bad as i32
}

pub async fn xxd(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "prieuc:g:l:s:n:", &["cols", "len", "seek", "name"]);
    let plain = o.has(&["p", "ps", "postscript", "plain"]);
    let upper = o.has(&["u"]);
    let input = o.ops.first().map(String::as_str);
    let mut data = match read_input(&ctx, input).await {
        Ok(d) => d,
        Err(e) => {
            ctx.err(&format!("xxd: {}\n", e));
            return 2;
        }
    };
    let write_out = |ctx: &Ctx, bytes: &[u8]| -> i32 {
        if let Some(f) = o.ops.get(1) {
            match ctx.k.open_file(&ctx.abs(f), "w") {
                Ok(fd) => {
                    let _ = ctx.k.write_fd(&fd, bytes);
                    0
                }
                Err(e) => {
                    ctx.err(&format!("xxd: {}: {}\n", f, e.description()));
                    2
                }
            }
        } else {
            ctx.out_bytes(bytes);
            0
        }
    };
    if o.has(&["r", "revert"]) {
        let text = String::from_utf8_lossy(&data).into_owned();
        let mut bytes = Vec::new();
        for line in text.lines() {
            let hex_part: String = if plain {
                line.to_string()
            } else {
                // "00000010: 6865 6c6c  hello" – take the hex area between ':' and the double space
                let rest = line.split_once(':').map(|(_, r)| r).unwrap_or(line);
                rest.split("  ").next().unwrap_or("").to_string()
            };
            let digits: Vec<u8> = hex_part.bytes().filter(|b| b.is_ascii_hexdigit()).collect();
            for pair in digits.chunks(2) {
                if pair.len() == 2 {
                    let s = std::str::from_utf8(pair).unwrap_or("00");
                    bytes.push(u8::from_str_radix(s, 16).unwrap_or(0));
                }
            }
        }
        return write_out(&ctx, &bytes);
    }
    let seek = o.val(&["s", "seek"]).and_then(parse_size).unwrap_or(0) as usize;
    data.drain(..seek.min(data.len()));
    if let Some(n) = o.val(&["l", "len"]).and_then(parse_size) {
        data.truncate(n as usize);
    }
    let hx = |b: u8| if upper { format!("{:02X}", b) } else { format!("{:02x}", b) };
    let mut out = String::new();
    if o.has(&["i"]) {
        let name: String = o
            .val(&["n", "name"])
            .map(String::from)
            .or_else(|| {
                input
                    .filter(|i| *i != "-")
                    .map(|i| i.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect())
            })
            .unwrap_or_default();
        let cols = o.val(&["c", "cols"]).and_then(|v| v.parse().ok()).unwrap_or(12usize).max(1);
        if !name.is_empty() {
            out.push_str(&format!("unsigned char {}[] = {{\n", name));
        }
        let rows: Vec<String> = data
            .chunks(cols)
            .map(|c| format!("  {}", c.iter().map(|b| format!("0x{}", hx(*b))).collect::<Vec<_>>().join(", ")))
            .collect();
        out.push_str(&rows.join(",\n"));
        if !rows.is_empty() {
            out.push('\n');
        }
        if !name.is_empty() {
            out.push_str(&format!("}};\nunsigned int {}_len = {};\n", name, data.len()));
        }
        ctx.out(&out);
        return 0;
    }
    if plain {
        let cols = o.val(&["c", "cols"]).and_then(|v| v.parse().ok()).unwrap_or(30usize).max(1);
        for c in data.chunks(cols) {
            out.push_str(&c.iter().map(|b| hx(*b)).collect::<String>());
            out.push('\n');
        }
        return write_out(&ctx, out.as_bytes());
    }
    let cols = o.val(&["c", "cols"]).and_then(|v| v.parse().ok()).unwrap_or(16usize).max(1);
    let group = o.val(&["g"]).and_then(|v| v.parse().ok()).unwrap_or(if o.has(&["e"]) { 4 } else { 2usize });
    let little = o.has(&["e"]);
    let group_str = |g: &[u8]| -> String {
        if little {
            g.iter().rev().map(|b| hx(*b)).collect()
        } else {
            g.iter().map(|b| hx(*b)).collect()
        }
    };
    let full_width = if group == 0 { cols * 2 } else { cols * 2 + cols.div_ceil(group) - 1 };
    for (i, c) in data.chunks(cols).enumerate() {
        let hexs = if group == 0 {
            c.iter().map(|b| hx(*b)).collect::<String>()
        } else {
            c.chunks(group).map(group_str).collect::<Vec<_>>().join(" ")
        };
        let asc: String = c.iter().map(|b| printable(*b)).collect();
        out.push_str(&format!("{:08x}: {:<w$}  {}\n", i * cols + seek, hexs, asc, w = full_width));
    }
    write_out(&ctx, out.as_bytes())
}

pub async fn strings(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "n:fat:#", &["bytes"]);
    let min: usize = o.val(&["n", "bytes", "#"]).and_then(|v| v.parse().ok()).unwrap_or(4).max(1);
    let radix = o.val(&["t"]).and_then(|v| v.chars().next());
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let mut status = 0;
    for op in &ops {
        let data = match read_input(&ctx, Some(op)).await {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("strings: {}\n", e));
                status = 1;
                continue;
            }
        };
        let mut out = String::new();
        let mut start = 0;
        let mut run = String::new();
        let flush = |out: &mut String, run: &mut String, start: usize| {
            if run.len() >= min {
                if o.has(&["f"]) {
                    out.push_str(&format!("{}: ", op));
                }
                match radix {
                    Some('d') => out.push_str(&format!("{:>7} ", start)),
                    Some('o') => out.push_str(&format!("{:>7o} ", start)),
                    Some('x') => out.push_str(&format!("{:>7x} ", start)),
                    _ => {}
                }
                out.push_str(run);
                out.push('\n');
            }
            run.clear();
        };
        for (i, b) in data.iter().enumerate() {
            if (0x20..0x7f).contains(b) || *b == b'\t' {
                if run.is_empty() {
                    start = i;
                }
                run.push(*b as char);
            } else {
                flush(&mut out, &mut run, start);
            }
        }
        flush(&mut out, &mut run, start);
        ctx.out(&out);
    }
    status
}

pub async fn cmp(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "lsbn:i:", &["bytes", "ignore-initial"]);
    if o.ops.is_empty() || o.ops.len() > 4 {
        ctx.err("cmp: usage: cmp [-ls] FILE1 [FILE2]\n");
        return 2;
    }
    let n1 = o.ops[0].clone();
    let n2 = o.ops.get(1).cloned().unwrap_or_else(|| "-".into());
    let mut bufs = Vec::new();
    for n in [&n1, &n2] {
        match read_input(&ctx, Some(n)).await {
            Ok(d) => bufs.push(d),
            Err(e) => {
                ctx.err(&format!("cmp: {}\n", e));
                return 2;
            }
        }
    }
    let skip1 = o.ops.get(2).and_then(|v| parse_size(v)).unwrap_or(0) as usize;
    let skip2 = o.ops.get(3).and_then(|v| parse_size(v)).unwrap_or(skip1 as u64) as usize;
    let mut a = &bufs[0][skip1.min(bufs[0].len())..];
    let mut b = &bufs[1][skip2.min(bufs[1].len())..];
    if let Some(n) = o.val(&["n", "bytes"]).and_then(parse_size) {
        a = &a[..(n as usize).min(a.len())];
        b = &b[..(n as usize).min(b.len())];
    }
    let silent = o.has(&["s", "quiet", "silent"]);
    let list = o.has(&["l", "verbose"]);
    let mut line = 1;
    let mut differ = false;
    let mut out = String::new();
    for i in 0..a.len().min(b.len()) {
        if a[i] != b[i] {
            differ = true;
            if silent {
                break;
            }
            if list {
                out.push_str(&format!("{} {:>3o} {:>3o}\n", i + 1, a[i], b[i]));
            } else {
                if o.has(&["b"]) {
                    out.push_str(&format!(
                        "{} {} differ: byte {}, line {} is {:>3o} {} {:>3o} {}\n",
                        n1,
                        n2,
                        i + 1,
                        line,
                        a[i],
                        printable(a[i]),
                        b[i],
                        printable(b[i])
                    ));
                } else {
                    out.push_str(&format!("{} {} differ: byte {}, line {}\n", n1, n2, i + 1, line));
                }
                break;
            }
        }
        if a[i] == b'\n' {
            line += 1;
        }
    }
    ctx.out(&out);
    if a.len() != b.len() && (!differ || list) {
        if !silent {
            let (short, n) = if a.len() < b.len() { (&n1, a.len()) } else { (&n2, b.len()) };
            ctx.err(&format!("cmp: EOF on {} after byte {}\n", short, n));
        }
        return 1;
    }
    differ as i32
}

// ---------------------------------------------------------------------------
// shuf / expr / factor
// ---------------------------------------------------------------------------

pub async fn shuf(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "ei:n:o:rz", &["input-range", "head-count", "output"]);
    let mut items: Vec<String> = if o.has(&["e", "echo"]) {
        o.ops.clone()
    } else if let Some(r) = o.val(&["i", "input-range"]) {
        let Some((lo, hi)) =
            r.split_once('-').and_then(|(a, b)| Some((a.parse::<i64>().ok()?, b.parse::<i64>().ok()?)))
        else {
            ctx.err(&format!("shuf: invalid input range: '{}'\n", r));
            return 1;
        };
        (lo..=hi).map(|n| n.to_string()).collect()
    } else {
        let (d, bad) = read_inputs(&ctx, &o.ops[..o.ops.len().min(1)]).await;
        if bad {
            return 1;
        }
        lines(&d)
    };
    let mut rng = Rng::new(&ctx);
    let count = o.val(&["n", "head-count"]).and_then(|v| v.parse::<usize>().ok());
    let mut out = String::new();
    if o.has(&["r", "repeat"]) {
        if items.is_empty() {
            return 1;
        }
        for _ in 0..count.unwrap_or(1000) {
            out.push_str(&items[rng.below(items.len() as u64) as usize]);
            out.push('\n');
        }
    } else {
        for i in (1..items.len()).rev() {
            let j = rng.below(i as u64 + 1) as usize;
            items.swap(i, j);
        }
        items.truncate(count.unwrap_or(items.len()));
        out = join_lines(&items);
    }
    if let Some(f) = o.val(&["o", "output"]) {
        let _ = ctx.k.with_vfs(|v| v.write_file(&ctx.abs(f), out.as_bytes(), crate::vfs::WriteOpts::overwrite()));
    } else {
        ctx.out(&out);
    }
    0
}

struct Expr<'a> {
    t: &'a [String],
    i: usize,
}

#[derive(Clone)]
enum EVal {
    Int(i64),
    Str(String),
}

impl EVal {
    fn as_int(&self) -> Option<i64> {
        match self {
            EVal::Int(n) => Some(*n),
            EVal::Str(s) => s.trim().parse().ok(),
        }
    }
    fn to_str(&self) -> String {
        match self {
            EVal::Int(n) => n.to_string(),
            EVal::Str(s) => s.clone(),
        }
    }
    fn is_null(&self) -> bool {
        match self {
            EVal::Int(n) => *n == 0,
            EVal::Str(s) => s.is_empty() || s.parse::<i64>().map(|n| n == 0).unwrap_or(false),
        }
    }
}

impl Expr<'_> {
    fn peek(&self) -> Option<&str> {
        self.t.get(self.i).map(|s| s.as_str())
    }
    fn next(&mut self) -> Result<String, String> {
        let v = self.t.get(self.i).cloned().ok_or_else(|| "syntax error: missing argument".to_string())?;
        self.i += 1;
        Ok(v)
    }
    fn or(&mut self) -> Result<EVal, String> {
        let mut l = self.and()?;
        while self.peek() == Some("|") {
            self.i += 1;
            let r = self.and()?;
            l = if !l.is_null() {
                l
            } else if !r.is_null() {
                r
            } else {
                EVal::Int(0)
            };
        }
        Ok(l)
    }
    fn and(&mut self) -> Result<EVal, String> {
        let mut l = self.cmp()?;
        while self.peek() == Some("&") {
            self.i += 1;
            let r = self.cmp()?;
            l = if !l.is_null() && !r.is_null() { l } else { EVal::Int(0) };
        }
        Ok(l)
    }
    fn cmp(&mut self) -> Result<EVal, String> {
        let mut l = self.add()?;
        while let Some(op) =
            self.peek().filter(|o| ["=", "==", "!=", "<", "<=", ">", ">="].contains(o)).map(String::from)
        {
            self.i += 1;
            let r = self.add()?;
            let ord = match (l.as_int(), r.as_int()) {
                (Some(a), Some(b)) => a.cmp(&b),
                _ => l.to_str().cmp(&r.to_str()),
            };
            let res = match op.as_str() {
                "=" | "==" => ord == Ordering::Equal,
                "!=" => ord != Ordering::Equal,
                "<" => ord == Ordering::Less,
                "<=" => ord != Ordering::Greater,
                ">" => ord == Ordering::Greater,
                _ => ord != Ordering::Less,
            };
            l = EVal::Int(res as i64);
        }
        Ok(l)
    }
    fn arith(l: &EVal, r: &EVal, op: &str) -> Result<EVal, String> {
        let (Some(a), Some(b)) = (l.as_int(), r.as_int()) else { return Err("non-integer argument".into()) };
        Ok(EVal::Int(match op {
            "+" => a.wrapping_add(b),
            "-" => a.wrapping_sub(b),
            "*" => a.wrapping_mul(b),
            "/" | "%" if b == 0 => return Err("division by zero".into()),
            "/" => a.wrapping_div(b),
            _ => a.wrapping_rem(b),
        }))
    }
    fn add(&mut self) -> Result<EVal, String> {
        let mut l = self.mul()?;
        while let Some(op) = self.peek().filter(|o| *o == "+" || *o == "-").map(String::from) {
            self.i += 1;
            let r = self.mul()?;
            l = Self::arith(&l, &r, &op)?;
        }
        Ok(l)
    }
    fn mul(&mut self) -> Result<EVal, String> {
        let mut l = self.colon()?;
        while let Some(op) = self.peek().filter(|o| ["*", "/", "%"].contains(o)).map(String::from) {
            self.i += 1;
            let r = self.colon()?;
            l = Self::arith(&l, &r, &op)?;
        }
        Ok(l)
    }
    fn colon(&mut self) -> Result<EVal, String> {
        let mut l = self.primary()?;
        while self.peek() == Some(":") {
            self.i += 1;
            let r = self.primary()?;
            l = Self::matches(&l.to_str(), &r.to_str())?;
        }
        Ok(l)
    }
    fn matches(s: &str, pat: &str) -> Result<EVal, String> {
        let re = regex_lite::Regex::new(&format!("^(?:{})", bre_to_ere(pat)))
            .map_err(|e| format!("invalid regex: {}", e))?;
        Ok(match re.captures(s) {
            Some(c) if c.len() > 1 => EVal::Str(c.get(1).map(|m| m.as_str().to_string()).unwrap_or_default()),
            Some(c) => EVal::Int(c[0].chars().count() as i64),
            None if re.captures_len() > 1 => EVal::Str(String::new()),
            None => EVal::Int(0),
        })
    }
    fn primary(&mut self) -> Result<EVal, String> {
        let t = self.next()?;
        match t.as_str() {
            "(" => {
                let v = self.or()?;
                if self.next()? != ")" {
                    return Err("syntax error: expecting ')'".into());
                }
                Ok(v)
            }
            "+" => Ok(EVal::Str(self.next()?)),
            "length" => Ok(EVal::Int(self.primary()?.to_str().chars().count() as i64)),
            "match" => {
                let s = self.primary()?.to_str();
                let p = self.primary()?.to_str();
                Self::matches(&s, &p)
            }
            "substr" => {
                let s: Vec<char> = self.primary()?.to_str().chars().collect();
                let pos = self.primary()?.as_int().unwrap_or(0);
                let len = self.primary()?.as_int().unwrap_or(0);
                if pos < 1 || len < 1 || pos as usize > s.len() {
                    return Ok(EVal::Str(String::new()));
                }
                Ok(EVal::Str(s.iter().skip(pos as usize - 1).take(len as usize).collect()))
            }
            "index" => {
                let s = self.primary()?.to_str();
                let chars = self.primary()?.to_str();
                Ok(EVal::Int(s.chars().position(|c| chars.contains(c)).map(|p| p as i64 + 1).unwrap_or(0)))
            }
            _ => Ok(match t.parse::<i64>() {
                Ok(n) if !t.starts_with('+') => EVal::Int(n),
                _ => EVal::Str(t),
            }),
        }
    }
}

pub async fn expr(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut p = Expr { t: args, i: 0 };
    match p.or() {
        Ok(_) if p.i < args.len() => {
            ctx.err(&format!("expr: syntax error: unexpected argument '{}'\n", args[p.i]));
            2
        }
        Ok(v) => {
            ctx.out(&format!("{}\n", v.to_str()));
            v.is_null() as i32
        }
        Err(e) => {
            ctx.err(&format!("expr: {}\n", e));
            2
        }
    }
}

pub async fn factor(ctx: Ctx) -> i32 {
    let nums: Vec<String> = if ctx.argv.len() > 1 {
        ctx.argv[1..].to_vec()
    } else {
        String::from_utf8_lossy(&ctx.read_all().await).split_whitespace().map(String::from).collect()
    };
    let mut status = 0;
    let mut out = String::new();
    for s in nums {
        let Ok(mut n) = s.parse::<u64>() else {
            ctx.err(&format!("factor: '{}' is not a valid positive integer\n", s));
            status = 1;
            continue;
        };
        out.push_str(&format!("{}:", n));
        let mut d = 2u64;
        while d.saturating_mul(d) <= n {
            while n % d == 0 {
                out.push_str(&format!(" {}", d));
                n /= d;
            }
            d += if d == 2 { 1 } else { 2 };
        }
        if n > 1 {
            out.push_str(&format!(" {}", n));
        }
        out.push('\n');
    }
    ctx.out(&out);
    status
}

// ---------------------------------------------------------------------------
// dos2unix / checksums / base32 / tsort
// ---------------------------------------------------------------------------

pub async fn dos2unix(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "ud");
    let to_unix = if o.has(&["u"]) {
        true
    } else if o.has(&["d"]) {
        false
    } else {
        ctx.name() == "dos2unix"
    };
    let convert = |d: &[u8]| -> Vec<u8> {
        let mut out = Vec::with_capacity(d.len());
        for (i, b) in d.iter().enumerate() {
            if to_unix {
                if *b == b'\r' && d.get(i + 1) == Some(&b'\n') {
                    continue;
                }
                out.push(*b);
            } else {
                if *b == b'\n' && (i == 0 || d[i - 1] != b'\r') {
                    out.push(b'\r');
                }
                out.push(*b);
            }
        }
        out
    };
    if o.ops.is_empty() {
        let d = ctx.read_all().await;
        ctx.out_bytes(&convert(&d));
        return 0;
    }
    let mut status = 0;
    for f in &o.ops {
        let p = ctx.abs(f);
        let r = ctx.k.with_vfs(|v| {
            let d = v.read_file(&p)?.to_vec();
            v.write_file(&p, &convert(&d), crate::vfs::WriteOpts::overwrite())
        });
        if let Err(e) = r {
            ctx.err(&format!("{}: {}: {}\n", ctx.name(), f, super::errno_msg(e)));
            status = 1;
        }
    }
    status
}

fn crc32_table(poly: u32, reflect: bool) -> [u32; 256] {
    let mut t = [0u32; 256];
    for (i, e) in t.iter_mut().enumerate() {
        let mut c = if reflect { i as u32 } else { (i as u32) << 24 };
        for _ in 0..8 {
            c = if reflect {
                if c & 1 != 0 {
                    poly ^ (c >> 1)
                } else {
                    c >> 1
                }
            } else if c & 0x8000_0000 != 0 {
                (c << 1) ^ poly
            } else {
                c << 1
            };
        }
        *e = c;
    }
    t
}

/// POSIX `cksum` CRC (polynomial 0x04C11DB7, length appended, complemented).
pub fn posix_cksum(data: &[u8]) -> u32 {
    let t = crc32_table(0x04C1_1DB7, false);
    let mut crc = 0u32;
    let step = |crc: u32, b: u8| (crc << 8) ^ t[((crc >> 24) as u8 ^ b) as usize];
    for b in data {
        crc = step(crc, *b);
    }
    let mut len = data.len() as u64;
    while len > 0 {
        crc = step(crc, len as u8);
        len >>= 8;
    }
    !crc
}

/// zlib/PNG CRC-32.
pub fn crc32(data: &[u8]) -> u32 {
    let t = crc32_table(0xEDB8_8320, true);
    let mut c = 0xFFFF_FFFFu32;
    for b in data {
        c = t[((c ^ *b as u32) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

pub async fn cksum(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "rs");
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let mut status = 0;
    let mut out = String::new();
    for op in &ops {
        let d = match read_input(&ctx, Some(op)).await {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("{}: {}\n", ctx.name(), e));
                status = 1;
                continue;
            }
        };
        let name = if o.ops.is_empty() { String::new() } else { format!(" {}", op) };
        match ctx.name() {
            "sum" if o.has(&["s"]) => {
                let s: u32 = d.iter().map(|b| *b as u32).fold(0u32, |a, b| a.wrapping_add(b));
                let r = (s & 0xffff) + (s >> 16);
                let r = (r & 0xffff) + (r >> 16);
                out.push_str(&format!("{} {}{}\n", r, d.len().div_ceil(512), name));
            }
            "sum" => {
                let mut c: u16 = 0;
                for b in &d {
                    c = c.rotate_right(1).wrapping_add(*b as u16);
                }
                out.push_str(&format!("{:05} {:5}{}\n", c, d.len().div_ceil(1024), name));
            }
            "crc32" => out.push_str(&format!("{:08x}{}\n", crc32(&d), name)),
            _ => out.push_str(&format!("{} {}{}\n", posix_cksum(&d), d.len(), name)),
        }
    }
    ctx.out(&out);
    status
}

fn digest(algo: &str, data: &[u8]) -> String {
    use sha2::Digest;
    let h = crate::builtins::hex;
    match algo {
        "md5sum" => h(&md5::Md5::digest(data)),
        "sha1sum" => h(&sha1::Sha1::digest(data)),
        "sha224sum" => h(&sha2::Sha224::digest(data)),
        "sha384sum" => h(&sha2::Sha384::digest(data)),
        "sha512sum" => h(&sha2::Sha512::digest(data)),
        _ => h(&sha2::Sha256::digest(data)),
    }
}

pub async fn hashsum(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "cbtwsq", &[]);
    let algo = ctx.name().to_string();
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let mut status = 0;
    if o.has(&["c", "check"]) {
        let status_only = o.has(&["s", "status"]);
        let quiet = o.has(&["q", "quiet"]);
        let mut failed = 0;
        let mut missing = 0;
        let mut out = String::new();
        for op in &ops {
            let list = match read_input(&ctx, Some(op)).await {
                Ok(d) => d,
                Err(e) => {
                    ctx.err(&format!("{}: {}\n", algo, e));
                    status = 1;
                    continue;
                }
            };
            for l in lines(&list) {
                let Some((want, file)) = l.split_once(' ') else { continue };
                let file = file.trim_start_matches([' ', '*']);
                let ok = match read_input(&ctx, Some(file)).await {
                    Ok(d) => digest(&algo, &d).eq_ignore_ascii_case(want),
                    Err(_) => {
                        missing += 1;
                        if !status_only {
                            ctx.err(&format!("{}: {}: No such file or directory\n", algo, file));
                            out.push_str(&format!("{}: FAILED open or read\n", file));
                        }
                        status = 1;
                        continue;
                    }
                };
                if !ok {
                    failed += 1;
                    status = 1;
                }
                if !status_only && !(quiet && ok) {
                    out.push_str(&format!("{}: {}\n", file, if ok { "OK" } else { "FAILED" }));
                }
            }
        }
        ctx.out(&out);
        if !status_only {
            if missing > 0 {
                ctx.err(&format!(
                    "{}: WARNING: {} listed file{} could not be read\n",
                    algo,
                    missing,
                    if missing == 1 { "" } else { "s" }
                ));
            }
            if failed > 0 {
                ctx.err(&format!(
                    "{}: WARNING: {} computed checksum{} did NOT match\n",
                    algo,
                    failed,
                    if failed == 1 { "" } else { "s" }
                ));
            }
        }
        return status;
    }
    let mut out = String::new();
    for op in &ops {
        match read_input(&ctx, Some(op)).await {
            Ok(d) => out.push_str(&format!("{}  {}\n", digest(&algo, &d), op)),
            Err(e) => {
                ctx.err(&format!("{}: {}\n", algo, e));
                status = 1;
            }
        }
    }
    ctx.out(&out);
    status
}

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub async fn base32(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "diw:", &["wrap"]);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    if bad {
        return 1;
    }
    if o.has(&["d", "decode"]) {
        let mut out = Vec::new();
        let (mut buf, mut bits) = (0u64, 0);
        for c in data.iter().filter(|c| !c.is_ascii_whitespace() && **c != b'=') {
            let Some(v) = B32.iter().position(|x| *x == c.to_ascii_uppercase()) else {
                if o.has(&["i"]) {
                    continue;
                }
                ctx.out_bytes(&out);
                ctx.err("base32: invalid input\n");
                return 1;
            };
            buf = (buf << 5) | v as u64;
            bits += 5;
            if bits >= 8 {
                bits -= 8;
                out.push((buf >> bits) as u8);
            }
        }
        ctx.out_bytes(&out);
        return 0;
    }
    let mut enc = String::new();
    for chunk in data.chunks(5) {
        let mut b = [0u8; 5];
        b[..chunk.len()].copy_from_slice(chunk);
        let v = b.iter().fold(0u64, |a, x| (a << 8) | *x as u64);
        let n = (chunk.len() * 8).div_ceil(5);
        for i in 0..8 {
            if i < n {
                enc.push(B32[((v >> (35 - i * 5)) & 31) as usize] as char);
            } else {
                enc.push('=');
            }
        }
    }
    let wrap: usize = o.val(&["w", "wrap"]).and_then(|v| v.parse().ok()).unwrap_or(76);
    let mut out = String::new();
    if wrap == 0 {
        out.push_str(&enc);
    } else {
        for (i, c) in enc.chars().enumerate() {
            if i > 0 && i % wrap == 0 {
                out.push('\n');
            }
            out.push(c);
        }
    }
    if !out.is_empty() {
        out.push('\n');
    }
    ctx.out(&out);
    0
}

pub async fn tsort(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "");
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    if bad {
        return 1;
    }
    let text = String::from_utf8_lossy(&data);
    let words: Vec<&str> = text.split_whitespace().collect();
    if !words.len().is_multiple_of(2) {
        ctx.err("tsort: -: input contains an odd number of tokens\n");
        return 1;
    }
    let mut order: Vec<String> = Vec::new();
    let mut idx: HashMap<String, usize> = HashMap::new();
    let mut succ: Vec<Vec<usize>> = Vec::new();
    let mut indeg: Vec<usize> = Vec::new();
    let mut id = |w: &str, order: &mut Vec<String>, succ: &mut Vec<Vec<usize>>, indeg: &mut Vec<usize>| -> usize {
        *idx.entry(w.to_string()).or_insert_with(|| {
            order.push(w.to_string());
            succ.push(Vec::new());
            indeg.push(0);
            order.len() - 1
        })
    };
    for p in words.chunks(2) {
        let a = id(p[0], &mut order, &mut succ, &mut indeg);
        let b = id(p[1], &mut order, &mut succ, &mut indeg);
        if a != b && !succ[a].contains(&b) {
            succ[a].push(b);
            indeg[b] += 1;
        }
    }
    let mut queue: std::collections::VecDeque<usize> = (0..order.len()).filter(|i| indeg[*i] == 0).collect();
    let mut out = String::new();
    let mut done = vec![false; order.len()];
    let mut status = 0;
    loop {
        while let Some(n) = queue.pop_front() {
            done[n] = true;
            out.push_str(&order[n]);
            out.push('\n');
            for &s in &succ[n] {
                indeg[s] -= 1;
                if indeg[s] == 0 {
                    queue.push_back(s);
                }
            }
        }
        // break a cycle by emitting the first unfinished node
        match (0..order.len()).find(|i| !done[*i]) {
            Some(n) => {
                if status == 0 {
                    ctx.err("tsort: -: input contains a loop:\n");
                }
                ctx.err(&format!("tsort: {}\n", order[n]));
                status = 1;
                indeg[n] = 0;
                queue.push_back(n);
            }
            None => break,
        }
    }
    ctx.out(&out);
    status
}

// ---------------------------------------------------------------------------
// seq / tr
// ---------------------------------------------------------------------------

fn decimals(s: &str) -> usize {
    if s.contains(['e', 'E']) {
        return 0;
    }
    s.split_once('.').map(|(_, f)| f.len()).unwrap_or(0)
}

pub async fn seq(ctx: Ctx) -> i32 {
    let mut sep = "\n".to_string();
    let mut fmt: Option<String> = None;
    let mut equal = false;
    let mut nums: Vec<String> = Vec::new();
    let args = &ctx.argv[1..];
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a.parse::<f64>().is_ok() {
            nums.push(a.clone());
        } else if a == "-s" || a == "--separator" {
            i += 1;
            sep = crate::shell::unescape(args.get(i).map(|s| s.as_str()).unwrap_or(""));
        } else if let Some(v) = a.strip_prefix("-s").or_else(|| a.strip_prefix("--separator=")) {
            sep = crate::shell::unescape(v);
        } else if a == "-f" || a == "--format" {
            i += 1;
            fmt = args.get(i).cloned();
        } else if let Some(v) = a.strip_prefix("-f").or_else(|| a.strip_prefix("--format=")) {
            fmt = Some(v.to_string());
        } else if a == "-w" || a == "--equal-width" {
            equal = true;
        } else {
            ctx.err(&format!("seq: invalid argument '{}'\n", a));
            return 1;
        }
        i += 1;
    }
    let (first, step, last) = match nums.len() {
        1 => ("1".to_string(), "1".to_string(), nums[0].clone()),
        2 => (nums[0].clone(), "1".to_string(), nums[1].clone()),
        3 => (nums[0].clone(), nums[1].clone(), nums[2].clone()),
        _ => {
            ctx.err("seq: missing operand\n");
            return 1;
        }
    };
    let prec = decimals(&first).max(decimals(&step));
    let (f, s, l): (f64, f64, f64) = (first.parse().unwrap(), step.parse().unwrap(), last.parse().unwrap());
    if s == 0.0 {
        ctx.err("seq: invalid Zero increment value: '0'\n");
        return 1;
    }
    let mut vals = Vec::new();
    let mut k = 0u64;
    loop {
        let v = f + s * k as f64;
        // tolerate floating point drift on the final value
        let eps = 1e-9 * s.abs();
        if (s > 0.0 && v > l + eps) || (s < 0.0 && v < l - eps) || vals.len() > 10_000_000 {
            break;
        }
        vals.push(v);
        k += 1;
    }
    let mut strs: Vec<String> = vals
        .iter()
        .map(|v| match &fmt {
            Some(fm) => crate::shell::printf(fm, &[format!("{}", v)]),
            None => format!("{:.p$}", v, p = prec),
        })
        .collect();
    if equal && fmt.is_none() {
        let w = strs.iter().map(|s| s.len()).max().unwrap_or(0);
        strs = strs
            .into_iter()
            .map(|s| match s.strip_prefix('-') {
                Some(r) => format!("-{:0>w$}", r, w = w - 1),
                None => format!("{:0>w$}", s, w = w),
            })
            .collect();
    }
    if !strs.is_empty() {
        ctx.out(&(strs.join(&sep) + "\n"));
    }
    0
}

fn tr_set(s: &str) -> Vec<char> {
    let cs: Vec<char> = s.chars().collect();
    let mut out: Vec<char> = Vec::new();
    let mut i = 0;
    let esc = |cs: &[char], i: &mut usize| -> char {
        // cs[*i] is the char after a backslash
        let c = cs[*i];
        *i += 1;
        match c {
            'n' => '\n',
            't' => '\t',
            'r' => '\r',
            'a' => '\x07',
            'b' => '\x08',
            'f' => '\x0c',
            'v' => '\x0b',
            '0'..='7' => {
                let mut v = c.to_digit(8).unwrap();
                for _ in 0..2 {
                    match cs.get(*i).and_then(|d| d.to_digit(8)) {
                        Some(d) => {
                            v = v * 8 + d;
                            *i += 1;
                        }
                        None => break,
                    }
                }
                char::from_u32(v).unwrap_or('\0')
            }
            other => other,
        }
    };
    let class = |name: &str| -> Option<Vec<char>> {
        let all = (0u8..=127).map(|b| b as char);
        Some(match name {
            "alpha" => all.filter(|c| c.is_ascii_alphabetic()).collect(),
            "digit" => all.filter(|c| c.is_ascii_digit()).collect(),
            "alnum" => all.filter(|c| c.is_ascii_alphanumeric()).collect(),
            "upper" => all.filter(|c| c.is_ascii_uppercase()).collect(),
            "lower" => all.filter(|c| c.is_ascii_lowercase()).collect(),
            "space" => all.filter(|c| c.is_ascii_whitespace() || *c == '\x0b').collect(),
            "blank" => vec![' ', '\t'],
            "punct" => all.filter(|c| c.is_ascii_punctuation()).collect(),
            "xdigit" => all.filter(|c| c.is_ascii_hexdigit()).collect(),
            "cntrl" => all.filter(|c| c.is_ascii_control()).collect(),
            "print" => all.filter(|c| (' '..='~').contains(c)).collect(),
            "graph" => all.filter(|c| c.is_ascii_graphic()).collect(),
            _ => return None,
        })
    };
    while i < cs.len() {
        if cs[i] == '[' && cs.get(i + 1) == Some(&':') {
            if let Some(end) = (i + 2..cs.len().saturating_sub(1)).find(|&j| cs[j] == ':' && cs[j + 1] == ']') {
                let name: String = cs[i + 2..end].iter().collect();
                if let Some(v) = class(&name) {
                    out.extend(v);
                    i = end + 2;
                    continue;
                }
            }
        }
        if cs[i] == '[' && cs.get(i + 1) == Some(&'=') && cs.get(i + 3) == Some(&'=') && cs.get(i + 4) == Some(&']') {
            out.push(cs[i + 2]);
            i += 5;
            continue;
        }
        // [c*n] repetition
        if cs[i] == '[' && cs.get(i + 2) == Some(&'*') {
            if let Some(end) = (i + 3..cs.len()).find(|&j| cs[j] == ']') {
                let n: String = cs[i + 3..end].iter().collect();
                let n: usize = if n.is_empty() { 0 } else { n.parse().unwrap_or(0) };
                // n == 0 means "fill" – mark with a large count, trimmed later
                out.extend(std::iter::repeat_n(cs[i + 1], if n == 0 { 4096 } else { n }));
                i = end + 1;
                continue;
            }
        }
        let c = if cs[i] == '\\' && i + 1 < cs.len() {
            i += 1;
            esc(&cs, &mut i)
        } else {
            i += 1;
            cs[i - 1]
        };
        if cs.get(i) == Some(&'-') && i + 1 < cs.len() {
            i += 1;
            let hi = if cs[i] == '\\' && i + 1 < cs.len() {
                i += 1;
                esc(&cs, &mut i)
            } else {
                i += 1;
                cs[i - 1]
            };
            if hi >= c {
                out.extend(c..=hi);
            }
            continue;
        }
        out.push(c);
    }
    out
}

pub async fn tr(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "cCdst");
    let complement = o.has(&["c", "C", "complement"]);
    let delete = o.has(&["d", "delete"]);
    let squeeze = o.has(&["s", "squeeze-repeats"]);
    if o.ops.is_empty() || (!delete && !squeeze && o.ops.len() < 2) {
        ctx.err("tr: missing operand\n");
        return 1;
    }
    let set1 = tr_set(&o.ops[0]);
    let mut set2 = o.ops.get(1).map(|s| tr_set(s)).unwrap_or_default();
    if o.has(&["t", "truncate-set1"]) {
        // handled implicitly: unmapped chars stay as-is
    }
    let in1 = |c: char| set1.contains(&c) != complement;
    let input = String::from_utf8_lossy(&ctx.read_all().await).into_owned();
    let mut out = String::with_capacity(input.len());
    let translating = !delete && !set2.is_empty();
    let squeeze_set: Vec<char> = if delete || !translating {
        if delete {
            set2.clone()
        } else {
            set1.clone()
        }
    } else {
        set2.clone()
    };
    let in_sq = |c: char| {
        if !delete && !translating {
            in1(c)
        } else {
            squeeze_set.contains(&c)
        }
    };
    if translating && set2.len() < set1.len() && !o.has(&["t", "truncate-set1"]) {
        let last = *set2.last().unwrap();
        set2.resize(set1.len(), last);
    }
    let mut last: Option<char> = None;
    for c in input.chars() {
        let mapped = if delete {
            if in1(c) {
                continue;
            }
            c
        } else if translating && in1(c) {
            if complement {
                *set2.last().unwrap()
            } else {
                // last occurrence wins, like GNU tr
                let pos = set1.iter().rposition(|x| *x == c).unwrap();
                *set2.get(pos).unwrap_or(&c)
            }
        } else {
            c
        };
        if squeeze && last == Some(mapped) && in_sq(mapped) {
            continue;
        }
        out.push(mapped);
        last = Some(mapped);
    }
    ctx.out(&out);
    0
}

// ---------------------------------------------------------------------------
// sort
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct KeyOpts {
    numeric: bool,
    general: bool,
    human: bool,
    version: bool,
    month: bool,
    fold: bool,
    reverse: bool,
    blanks: bool,
    dict: bool,
    ignore_nonprint: bool,
}

impl KeyOpts {
    fn apply(&mut self, c: char) -> bool {
        match c {
            'n' => self.numeric = true,
            'g' => self.general = true,
            'h' => self.human = true,
            'V' => self.version = true,
            'M' => self.month = true,
            'f' => self.fold = true,
            'r' => self.reverse = true,
            'b' => self.blanks = true,
            'd' => self.dict = true,
            'i' => self.ignore_nonprint = true,
            _ => return false,
        }
        true
    }
    fn any_type(&self) -> bool {
        self.numeric
            || self.general
            || self.human
            || self.version
            || self.month
            || self.fold
            || self.dict
            || self.ignore_nonprint
            || self.blanks
            || self.reverse
    }
}

#[derive(Clone)]
struct SortKey {
    f1: usize,
    c1: usize,
    f2: Option<usize>,
    c2: usize,
    opts: KeyOpts,
}

fn parse_key(spec: &str, global: &KeyOpts) -> Option<SortKey> {
    let (a, b) = match spec.split_once(',') {
        Some((a, b)) => (a, Some(b)),
        None => (spec, None),
    };
    let mut opts = KeyOpts::default();
    let mut pos = |s: &str| -> Option<(usize, usize)> {
        let end = s.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(s.len());
        for c in s[end..].chars() {
            if !opts.apply(c) {
                return None;
            }
        }
        let p = &s[..end];
        let (f, c) = match p.split_once('.') {
            Some((f, c)) => (f.parse().ok()?, c.parse().ok()?),
            None => (p.parse().ok()?, 0),
        };
        Some((f, c))
    };
    let (f1, c1) = pos(a)?;
    let (f2, c2) = match b {
        Some(b) => {
            let (f, c) = pos(b)?;
            (Some(f), c)
        }
        None => (None, 0),
    };
    if f1 == 0 {
        return None;
    }
    if !opts.any_type() {
        opts = global.clone();
    }
    Some(SortKey { f1, c1: c1.max(1), f2, c2, opts })
}

/// Byte ranges of fields: with a separator, split on it; otherwise each field is leading blanks + non-blanks.
fn field_ranges(line: &str, sep: Option<char>) -> Vec<(usize, usize)> {
    let mut v = Vec::new();
    match sep {
        Some(c) => {
            let mut start = 0;
            for (i, ch) in line.char_indices() {
                if ch == c {
                    v.push((start, i));
                    start = i + ch.len_utf8();
                }
            }
            v.push((start, line.len()));
        }
        None => {
            let b = line.as_bytes();
            let mut i = 0;
            while i < b.len() {
                let start = i;
                while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
                    i += 1;
                }
                while i < b.len() && b[i] != b' ' && b[i] != b'\t' {
                    i += 1;
                }
                v.push((start, i));
            }
        }
    }
    v
}

fn extract_key<'a>(line: &'a str, k: &SortKey, sep: Option<char>) -> &'a str {
    let fr = field_ranges(line, sep);
    let skip_blanks = |s: usize, e: usize| -> usize {
        let mut s = s;
        while s < e && (line.as_bytes()[s] == b' ' || line.as_bytes()[s] == b'\t') {
            s += 1;
        }
        s
    };
    let start = match fr.get(k.f1 - 1) {
        Some(&(s, e)) => {
            let s = if k.opts.blanks || (sep.is_none() && k.c1 > 1) { skip_blanks(s, e) } else { s };
            (s + k.c1 - 1).min(e)
        }
        None => return "",
    };
    let end = match k.f2 {
        None => line.len(),
        Some(f2) => match fr.get(f2 - 1) {
            Some(&(s, e)) => {
                if k.c2 == 0 {
                    e
                } else {
                    let s = if k.opts.blanks { skip_blanks(s, e) } else { s };
                    (s + k.c2).min(e)
                }
            }
            None => line.len(),
        },
    };
    let (start, end) = (floor_char(line, start), floor_char(line, end.max(start)));
    &line[start..end]
}

fn floor_char(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn leading_num(s: &str) -> f64 {
    let t = s.trim_start();
    let mut end = 0;
    let b = t.as_bytes();
    if end < b.len() && b[end] == b'-' {
        end += 1;
    }
    let mut seen_dot = false;
    while end < b.len() && (b[end].is_ascii_digit() || (b[end] == b'.' && !seen_dot) || b[end] == b',') {
        seen_dot |= b[end] == b'.';
        end += 1;
    }
    t[..end].replace(',', "").parse().unwrap_or(0.0)
}

fn human_num(s: &str) -> f64 {
    let t = s.trim();
    let n = leading_num(t);
    let num_len = t.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-')).unwrap_or(t.len());
    let mult = match t[num_len..].chars().next() {
        Some('K' | 'k') => 1e3,
        Some('M') => 1e6,
        Some('G') => 1e9,
        Some('T') => 1e12,
        Some('P') => 1e15,
        Some('E') => 1e18,
        _ => 1.0,
    };
    n * mult
}

fn month_num(s: &str) -> u32 {
    const M: [&str; 12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    let t = s.trim_start().to_uppercase();
    M.iter().position(|m| t.starts_with(m)).map(|p| p as u32 + 1).unwrap_or(0)
}

pub fn version_cmp(a: &str, b: &str) -> Ordering {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    let (mut i, mut j) = (0, 0);
    while i < ab.len() && j < bb.len() {
        if ab[i].is_ascii_digit() && bb[j].is_ascii_digit() {
            let si = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            let na = a[si..i].trim_start_matches('0');
            let nb = b[sj..j].trim_start_matches('0');
            let o = na.len().cmp(&nb.len()).then_with(|| na.cmp(nb));
            if o != Ordering::Equal {
                return o;
            }
        } else {
            let o = ab[i].cmp(&bb[j]);
            if o != Ordering::Equal {
                return o;
            }
            i += 1;
            j += 1;
        }
    }
    (ab.len() - i).cmp(&(bb.len() - j))
}

fn cmp_key(a: &str, b: &str, k: &KeyOpts) -> Ordering {
    let (a, b) = if k.blanks { (a.trim_start(), b.trim_start()) } else { (a, b) };
    let o = if k.numeric {
        leading_num(a).partial_cmp(&leading_num(b)).unwrap_or(Ordering::Equal)
    } else if k.general {
        let p = |s: &str| s.trim().parse::<f64>().unwrap_or(f64::NEG_INFINITY);
        p(a).partial_cmp(&p(b)).unwrap_or(Ordering::Equal)
    } else if k.human {
        human_num(a).partial_cmp(&human_num(b)).unwrap_or(Ordering::Equal)
    } else if k.month {
        month_num(a).cmp(&month_num(b))
    } else if k.version {
        version_cmp(a, b)
    } else if k.fold || k.dict || k.ignore_nonprint {
        let norm = |s: &str| -> String {
            s.chars()
                .filter(|c| !k.dict || c.is_alphanumeric() || c.is_whitespace())
                .filter(|c| !k.ignore_nonprint || !c.is_control())
                .map(|c| if k.fold { c.to_ascii_uppercase() } else { c })
                .collect()
        };
        norm(a).cmp(&norm(b))
    } else {
        a.cmp(b)
    };
    if k.reverse {
        o.reverse()
    } else {
        o
    }
}

pub async fn sort(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(
        ctx,
        "nghVMfrbdiuszcCRk:t:o:S:T:m",
        &["key", "field-separator", "output", "buffer-size", "temporary-directory", "parallel", "sort"],
        2
    );
    let mut global = KeyOpts::default();
    for (k, v) in &o.opts {
        match k.as_str() {
            "numeric-sort" => global.numeric = true,
            "general-numeric-sort" => global.general = true,
            "human-numeric-sort" => global.human = true,
            "version-sort" => global.version = true,
            "month-sort" => global.month = true,
            "ignore-case" => global.fold = true,
            "reverse" => global.reverse = true,
            "ignore-leading-blanks" => global.blanks = true,
            "dictionary-order" => global.dict = true,
            "sort" => match v.as_deref() {
                Some("numeric") => global.numeric = true,
                Some("version") => global.version = true,
                Some("human-numeric") => global.human = true,
                Some("general-numeric") => global.general = true,
                Some("month") => global.month = true,
                _ => {}
            },
            s if s.len() == 1 => {
                global.apply(s.chars().next().unwrap());
            }
            _ => {}
        }
    }
    let sep = match o.val(&["t", "field-separator"]) {
        Some(s) => {
            let s = crate::shell::unescape(s);
            if s.chars().count() != 1 {
                ctx.err("sort: multi-character tab\n");
                return 2;
            }
            s.chars().next()
        }
        None => None,
    };
    let mut keys = Vec::new();
    for spec in o.vals(&["k", "key"]) {
        match parse_key(spec, &global) {
            Some(k) => keys.push(k),
            None => {
                ctx.err(&format!("sort: invalid field specification '{}'\n", spec));
                return 2;
            }
        }
    }
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    if bad {
        return 2;
    }
    let zero = o.has(&["z", "zero-terminated"]);
    let text = String::from_utf8_lossy(&data).into_owned();
    let term = if zero { '\0' } else { '\n' };
    let mut ls: Vec<&str> = text.split(term).collect();
    if ls.last() == Some(&"") {
        ls.pop();
    }
    let stable = o.has(&["s", "stable"]);
    let unique = o.has(&["u", "unique"]);
    let cmp = |a: &&str, b: &&str| -> Ordering {
        if keys.is_empty() {
            let o = cmp_key(a, b, &global);
            if o != Ordering::Equal || stable || unique || !global.any_type() {
                return o;
            }
        } else {
            for k in &keys {
                let o = cmp_key(extract_key(a, k, sep), extract_key(b, k, sep), &k.opts);
                if o != Ordering::Equal {
                    return o;
                }
            }
            if stable || unique {
                return Ordering::Equal;
            }
        }
        // last-resort comparison of whole lines
        let o = a.cmp(b);
        if global.reverse {
            o.reverse()
        } else {
            o
        }
    };
    if o.has(&["c", "C", "check"]) {
        for i in 1..ls.len() {
            let ord = cmp(&ls[i - 1], &ls[i]);
            if ord == Ordering::Greater || (unique && ord == Ordering::Equal) {
                if !o.has(&["C"]) {
                    ctx.err(&format!("sort: -:{}: disorder: {}\n", i + 1, ls[i]));
                }
                return 1;
            }
        }
        return 0;
    }
    if o.has(&["R", "random-sort"]) {
        let mut rng = Rng::new(&ctx);
        for i in (1..ls.len()).rev() {
            let j = rng.below(i as u64 + 1) as usize;
            ls.swap(i, j);
        }
    } else {
        ls.sort_by(cmp);
    }
    if unique {
        ls.dedup_by(|a, b| cmp(a, b) == Ordering::Equal);
    }
    let mut out = String::new();
    for l in ls {
        out.push_str(l);
        out.push(term);
    }
    if let Some(f) = o.val(&["o", "output"]) {
        if let Err(e) =
            ctx.k.with_vfs(|v| v.write_file(&ctx.abs(f), out.as_bytes(), crate::vfs::WriteOpts::overwrite()))
        {
            ctx.err(&format!("sort: {}: {}\n", f, super::errno_msg(e)));
            return 2;
        }
    } else {
        ctx.out(&out);
    }
    0
}

// ---------------------------------------------------------------------------
// cut / head / tail / uniq
// ---------------------------------------------------------------------------

fn parse_list(spec: &str) -> Option<Vec<(usize, usize)>> {
    let mut v = Vec::new();
    for part in spec.split([',', ' ']).filter(|p| !p.is_empty()) {
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (
                if a.is_empty() { 1 } else { a.parse().ok()? },
                if b.is_empty() { usize::MAX } else { b.parse().ok()? },
            ),
            None => {
                let n = part.parse().ok()?;
                (n, n)
            }
        };
        if a == 0 || b < a {
            return None;
        }
        v.push((a, b));
    }
    Some(v)
}

pub async fn cut(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "b:c:f:d:snz", &["bytes", "characters", "fields", "delimiter", "output-delimiter"]);
    let (mode, spec) = if let Some(s) = o.val(&["f", "fields"]) {
        ('f', s)
    } else if let Some(s) = o.val(&["c", "characters"]) {
        ('c', s)
    } else if let Some(s) = o.val(&["b", "bytes"]) {
        ('b', s)
    } else {
        ctx.err("cut: you must specify a list of bytes, characters, or fields\n");
        return 1;
    };
    let Some(ranges) = parse_list(spec) else {
        ctx.err(&format!("cut: invalid field range '{}'\n", spec));
        return 1;
    };
    let complement = o.has(&["complement"]);
    let sel = |i: usize| ranges.iter().any(|(a, b)| i >= *a && i <= *b) != complement;
    let delim = o.val(&["d", "delimiter"]).map(|d| d.chars().next().unwrap_or('\t')).unwrap_or('\t');
    let only_delim = o.has(&["s", "only-delimited"]);
    let out_delim = o.val(&["output-delimiter"]).map(String::from);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let mut out = String::new();
    for line in lines(&data) {
        match mode {
            'f' => {
                if !line.contains(delim) {
                    if !only_delim {
                        out.push_str(&line);
                        out.push('\n');
                    }
                    continue;
                }
                let od = out_delim.clone().unwrap_or_else(|| delim.to_string());
                let parts: Vec<&str> =
                    line.split(delim).enumerate().filter(|(i, _)| sel(i + 1)).map(|(_, p)| p).collect();
                out.push_str(&parts.join(&od));
            }
            'c' => {
                let mut prev = false;
                for (i, c) in line.chars().enumerate() {
                    let s = sel(i + 1);
                    if s && !prev && i > 0 && out_delim.is_some() && !out.ends_with('\n') && !out.is_empty() {
                        out.push_str(out_delim.as_deref().unwrap());
                    }
                    if s {
                        out.push(c);
                    }
                    prev = s;
                }
            }
            _ => {
                let bytes: Vec<u8> = line.bytes().enumerate().filter(|(i, _)| sel(i + 1)).map(|(_, b)| b).collect();
                out.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        out.push('\n');
    }
    ctx.out(&out);
    bad as i32
}

/// `-n N` / `-c N` count: returns (count, negative-or-plus-prefixed).
fn parse_count(s: &str) -> Option<(u64, char)> {
    let (sign, rest) = match s.chars().next() {
        Some(c @ ('-' | '+')) => (c, &s[1..]),
        _ => (' ', s),
    };
    parse_size(rest).map(|n| (n, sign))
}

fn header(ctx: &Ctx, name: &str, first: &mut bool) {
    let n = if name == "-" { "standard input" } else { name };
    ctx.out(&format!("{}==> {} <==\n", if *first { "" } else { "\n" }, n));
    *first = false;
}

pub async fn head(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "n:c:qv#", &["lines", "bytes"]);
    let lines_spec = o.val(&["n", "lines", "#"]).unwrap_or("10");
    let bytes_spec = o.val(&["c", "bytes"]);
    let (count, sign) = match parse_count(bytes_spec.unwrap_or(lines_spec)) {
        Some(c) => c,
        None => {
            ctx.err(&format!(
                "head: invalid number of {}: '{}'\n",
                if bytes_spec.is_some() { "bytes" } else { "lines" },
                bytes_spec.unwrap_or(lines_spec)
            ));
            return 1;
        }
    };
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let headers = (ops.len() > 1 && !o.has(&["q", "quiet", "silent"])) || o.has(&["v", "verbose"]);
    let mut first = true;
    let mut status = 0;
    for op in &ops {
        // stream stdin for the common `cmd | head -n N` case so infinite producers terminate
        if op == "-" && bytes_spec.is_none() && sign != '-' {
            if headers {
                header(&ctx, op, &mut first);
            }
            let mut seen = 0;
            let mut buf = Vec::new();
            while seen < count {
                let chunk = ctx.read(65536).await;
                if chunk.is_empty() {
                    ctx.out_bytes(&buf);
                    break;
                }
                buf.extend(chunk);
                let mut cut = 0;
                for (i, b) in buf.iter().enumerate() {
                    if *b == b'\n' {
                        seen += 1;
                        cut = i + 1;
                        if seen >= count {
                            break;
                        }
                    }
                }
                ctx.out_bytes(&buf[..cut]);
                buf.drain(..cut);
            }
            continue;
        }
        let data = match read_input(&ctx, Some(op)).await {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("head: cannot open {}\n", e));
                status = 1;
                continue;
            }
        };
        if headers {
            header(&ctx, op, &mut first);
        }
        let n = count as usize;
        if bytes_spec.is_some() {
            let end = if sign == '-' { data.len().saturating_sub(n) } else { n.min(data.len()) };
            ctx.out_bytes(&data[..end]);
        } else {
            let ls: Vec<&[u8]> = data.split_inclusive(|b| *b == b'\n').collect();
            let end = if sign == '-' { ls.len().saturating_sub(n) } else { n.min(ls.len()) };
            ctx.out_bytes(&ls[..end].concat());
        }
    }
    status
}

pub async fn tail(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "n:c:qvfFs:#", &["lines", "bytes", "sleep-interval", "pid"]);
    let lines_spec = o.val(&["n", "lines", "#"]).unwrap_or("10");
    let bytes_spec = o.val(&["c", "bytes"]);
    let (count, sign) = match parse_count(bytes_spec.unwrap_or(lines_spec)) {
        Some(c) => c,
        None => {
            ctx.err(&format!("tail: invalid number of lines: '{}'\n", bytes_spec.unwrap_or(lines_spec)));
            return 1;
        }
    };
    let follow = o.has(&["f", "F", "follow", "retry"]);
    let ops = if o.ops.is_empty() { vec!["-".to_string()] } else { o.ops.clone() };
    let headers = (ops.len() > 1 && !o.has(&["q", "quiet", "silent"])) || o.has(&["v", "verbose"]);
    let mut first = true;
    let mut status = 0;
    let n = count as usize;
    let mut sizes = Vec::new();
    for op in &ops {
        let data = match read_input(&ctx, Some(op)).await {
            Ok(d) => d,
            Err(e) => {
                ctx.err(&format!("tail: cannot open {}\n", e));
                status = 1;
                sizes.push(None);
                continue;
            }
        };
        sizes.push(Some(data.len()));
        if headers {
            header(&ctx, op, &mut first);
        }
        if bytes_spec.is_some() {
            let start = if sign == '+' { n.saturating_sub(1).min(data.len()) } else { data.len().saturating_sub(n) };
            ctx.out_bytes(&data[start..]);
        } else {
            let ls: Vec<&[u8]> = data.split_inclusive(|b| *b == b'\n').collect();
            let start = if sign == '+' { n.saturating_sub(1).min(ls.len()) } else { ls.len().saturating_sub(n) };
            ctx.out_bytes(&ls[start..].concat());
        }
    }
    if follow && ops.iter().any(|o| o != "-") {
        let interval = o.val(&["s", "sleep-interval"]).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.5) * 1000.0;
        let mut last_hdr: Option<usize> = if headers { Some(ops.len() - 1) } else { None };
        loop {
            ctx.k.host().sleep(interval).await;
            for (i, op) in ops.iter().enumerate() {
                if op == "-" {
                    continue;
                }
                let data = ctx.k.vfs().read_file(&ctx.abs(op)).map(|d| d.to_vec()).ok();
                let Some(d) = data else { continue };
                let prev = sizes[i].unwrap_or(0);
                if d.len() < prev {
                    ctx.err(&format!("tail: {}: file truncated\n", op));
                    sizes[i] = Some(0);
                    ctx.out_bytes(&d);
                } else if d.len() > prev {
                    if headers && last_hdr != Some(i) {
                        header(&ctx, op, &mut false);
                        last_hdr = Some(i);
                    }
                    ctx.out_bytes(&d[prev..]);
                }
                sizes[i] = Some(d.len());
            }
        }
    }
    status
}

pub async fn uniq(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "cdDuif:s:w:z", &["skip-fields", "skip-chars", "check-chars", "all-repeated", "group"]);
    let count = o.has(&["c", "count"]);
    let dups = o.has(&["d", "repeated"]);
    let all_dups = o.has(&["D", "all-repeated"]);
    let uniq_only = o.has(&["u", "unique"]);
    let ci = o.has(&["i", "ignore-case"]);
    let skip_f: usize = o.val(&["f", "skip-fields"]).and_then(|v| v.parse().ok()).unwrap_or(0);
    let skip_c: usize = o.val(&["s", "skip-chars"]).and_then(|v| v.parse().ok()).unwrap_or(0);
    let check: Option<usize> = o.val(&["w", "check-chars"]).and_then(|v| v.parse().ok());
    let data = match read_input(&ctx, o.ops.first().map(String::as_str)).await {
        Ok(d) => d,
        Err(e) => {
            ctx.err(&format!("uniq: {}\n", e));
            return 1;
        }
    };
    let key = |l: &str| -> String {
        let mut s = l;
        for _ in 0..skip_f {
            s = s.trim_start_matches([' ', '\t']);
            s = s.trim_start_matches(|c| c != ' ' && c != '\t');
        }
        let mut k: String = s.chars().skip(skip_c).collect();
        if let Some(w) = check {
            k = k.chars().take(w).collect();
        }
        if ci {
            k.to_lowercase()
        } else {
            k
        }
    };
    let ls = lines(&data);
    let mut out = String::new();
    let mut i = 0;
    while i < ls.len() {
        let k = key(&ls[i]);
        let mut j = i + 1;
        while j < ls.len() && key(&ls[j]) == k {
            j += 1;
        }
        let n = j - i;
        let show = if dups || all_dups {
            n > 1
        } else if uniq_only {
            n == 1
        } else {
            true
        };
        if show {
            if all_dups {
                for l in &ls[i..j] {
                    out.push_str(l);
                    out.push('\n');
                }
            } else if count {
                out.push_str(&format!("{:>7} {}\n", n, ls[i]));
            } else {
                out.push_str(&ls[i]);
                out.push('\n');
            }
        }
        i = j;
    }
    if let Some(f) = o.ops.get(1) {
        let _ = ctx.k.with_vfs(|v| v.write_file(&ctx.abs(f), out.as_bytes(), crate::vfs::WriteOpts::overwrite()));
    } else {
        ctx.out(&out);
    }
    0
}

// ---------------------------------------------------------------------------
// fmt / column
// ---------------------------------------------------------------------------

pub async fn fmt(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "w:su#", &["width"]);
    let width: usize = o.val(&["w", "width", "#"]).and_then(|v| v.parse().ok()).unwrap_or(75).max(1);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let mut out = String::new();
    let mut para: Vec<String> = Vec::new();
    let mut indent = String::new();
    let flush = |out: &mut String, para: &mut Vec<String>, indent: &str| {
        if para.is_empty() {
            return;
        }
        let mut line = indent.to_string();
        let mut empty = true;
        for w in para.drain(..) {
            if !empty && line.chars().count() + 1 + w.chars().count() > width {
                out.push_str(&line);
                out.push('\n');
                line = indent.to_string();
                empty = true;
            }
            if !empty {
                line.push(' ');
            }
            line.push_str(&w);
            empty = false;
        }
        out.push_str(&line);
        out.push('\n');
    };
    for l in lines(&data) {
        if l.trim().is_empty() {
            flush(&mut out, &mut para, &indent);
            out.push('\n');
            continue;
        }
        if para.is_empty() {
            indent = l.chars().take_while(|c| c.is_whitespace()).collect();
        }
        para.extend(l.split_whitespace().map(String::from));
    }
    flush(&mut out, &mut para, &indent);
    ctx.out(&out);
    bad as i32
}

pub async fn column(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "ts:o:c:xR:", &["separator", "output-separator"]);
    let (data, bad) = read_inputs(&ctx, &o.ops).await;
    let ls: Vec<String> = lines(&data).into_iter().filter(|l| !l.trim().is_empty()).collect();
    let mut out = String::new();
    if o.has(&["t", "table"]) {
        let seps: Option<Vec<char>> = o.val(&["s", "separator"]).map(|s| crate::shell::unescape(s).chars().collect());
        let osep = o.val(&["o", "output-separator"]).map(crate::shell::unescape).unwrap_or_else(|| "  ".into());
        let right: Vec<usize> =
            o.val(&["R"]).map(|s| s.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or_default();
        let rows: Vec<Vec<String>> = ls
            .iter()
            .map(|l| match &seps {
                Some(s) => l.split(|c| s.contains(&c)).map(String::from).collect(),
                None => l.split_whitespace().map(String::from).collect(),
            })
            .collect();
        let ncol = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        let mut w = vec![0; ncol];
        for r in &rows {
            for (i, c) in r.iter().enumerate() {
                w[i] = w[i].max(c.chars().count());
            }
        }
        for r in &rows {
            let mut line = String::new();
            for (i, c) in r.iter().enumerate() {
                if i > 0 {
                    line.push_str(&osep);
                }
                if right.contains(&(i + 1)) {
                    line.push_str(&format!("{:>w$}", c, w = w[i]));
                } else if i + 1 < r.len() {
                    line.push_str(&format!("{:<w$}", c, w = w[i]));
                } else {
                    line.push_str(c);
                }
            }
            out.push_str(line.trim_end());
            out.push('\n');
        }
    } else {
        let total: usize = o.val(&["c"]).and_then(|v| v.parse().ok()).unwrap_or_else(|| ctx.columns() as usize);
        let maxw = ls.iter().map(|l| l.chars().count()).max().unwrap_or(0);
        let colw = (maxw / 8 + 1) * 8;
        let ncols = (total / colw.max(1)).max(1);
        let nrows = ls.len().div_ceil(ncols);
        for r in 0..nrows {
            let mut line = String::new();
            for c in 0..ncols {
                let idx = if o.has(&["x"]) { r * ncols + c } else { c * nrows + r };
                if let Some(item) = ls.get(idx) {
                    line.push_str(&format!("{:<w$}", item, w = colw));
                }
            }
            out.push_str(line.trim_end());
            out.push('\n');
        }
    }
    ctx.out(&out);
    bad as i32
}
