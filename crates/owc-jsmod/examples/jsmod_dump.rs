//! Dump owc-jsmod analysis results as JSON lines, for differential testing
//! against es-module-lexer / cjs-module-lexer (see scripts/differential.mjs).
//!
//! Usage:
//!   jsmod_dump analyze < file-list        # one path per line on stdin
//!   jsmod_dump rewrite <in> <out>         # write rewrite_esm(in) to out
//!   jsmod_dump rewrite-cjs <in> <out>     # write rewrite_cjs(in) to out
//!   jsmod_dump bench <file> [iters]       # time analyze_esm / analyze_cjs / rewrite_esm

use std::io::{BufRead, Write};
use std::time::Instant;

use owc_jsmod::*;

fn q(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn kind(k: ImportKind) -> &'static str {
    match k {
        ImportKind::Static => "static",
        ImportKind::ExportFrom => "export",
        ImportKind::DynamicLiteral => "dynamic",
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(|s| s.as_str()) {
        Some("analyze") => {
            let stdin = std::io::stdin();
            let stdout = std::io::stdout();
            let mut out = std::io::BufWriter::new(stdout.lock());
            for line in stdin.lock().lines() {
                let path = line.unwrap();
                if path.is_empty() {
                    continue;
                }
                let bytes = match std::fs::read(&path) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let src = String::from_utf8_lossy(&bytes);
                let esm = match analyze_esm(&src) {
                    Ok(a) => {
                        let imps: Vec<String> = a
                            .imports
                            .iter()
                            .map(|r| format!("[{},{}]", q(kind(r.kind)), q(&r.specifier)))
                            .collect();
                        format!(
                            "{{\"ok\":true,\"imports\":[{}],\"hms\":{},\"meta\":{},\"dyn\":{},\"tla\":{}}}",
                            imps.join(","),
                            a.has_module_syntax,
                            a.has_import_meta,
                            a.has_dynamic_import,
                            a.has_top_level_await
                        )
                    }
                    Err(e) => format!("{{\"ok\":false,\"err\":{}}}", q(&e.to_string())),
                };
                let c = analyze_cjs(&src);
                let ex: Vec<String> = c.exports.iter().map(|s| q(s)).collect();
                let re: Vec<String> = c.reexports.iter().map(|s| q(s)).collect();
                writeln!(
                    out,
                    "{{\"file\":{},\"esm\":{},\"cjs\":{{\"exports\":[{}],\"reexports\":[{}]}}}}",
                    q(&path),
                    esm,
                    ex.join(","),
                    re.join(",")
                )
                .unwrap();
            }
        }
        Some("rewrite-batch") => {
            // stdin: file list; writes <outdir>/<i>.esm.mjs and <outdir>/<i>.cjs.js
            let outdir = &args[2];
            let stdin = std::io::stdin();
            for (i, line) in stdin.lock().lines().enumerate() {
                let path = line.unwrap();
                let src = match std::fs::read_to_string(&path) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                if let Ok(o) = rewrite_esm(&src, &mut |s, _| Some(format!("/@resolved/{s}"))) {
                    std::fs::write(format!("{outdir}/{i}.esm.mjs"), o).unwrap();
                }
                std::fs::write(format!("{outdir}/{i}.cjs.js"), rewrite_cjs(&src)).unwrap();
            }
        }
        Some("rewrite") | Some("rewrite-cjs") => {
            let src = std::fs::read_to_string(&args[2]).expect("read");
            let res = if args[1] == "rewrite" {
                rewrite_esm(&src, &mut |s, _| Some(format!("/@resolved/{s}")))
            } else {
                Ok(rewrite_cjs(&src))
            };
            match res {
                Ok(o) => {
                    assert_eq!(
                        o.matches('\n').count(),
                        src.matches('\n').count(),
                        "newline count changed"
                    );
                    std::fs::write(&args[3], o).expect("write");
                }
                Err(e) => {
                    eprintln!("lex error: {e}");
                    std::process::exit(2);
                }
            }
        }
        Some("bench") => {
            let src = std::fs::read_to_string(&args[2]).expect("read");
            let iters: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(10);
            let mb = src.len() as f64 / 1e6;
            let t = Instant::now();
            let mut n = 0;
            for _ in 0..iters {
                n += analyze_esm(&src).map(|a| a.imports.len()).unwrap_or(0);
            }
            let e = t.elapsed().as_secs_f64() / iters as f64;
            println!("analyze_esm: {:.2} ms/iter for {:.2} MB ({:.0} MB/s) [{}]", e * 1e3, mb, mb / e, n);
            let t = Instant::now();
            for _ in 0..iters {
                n += rewrite_esm(&src, &mut |s, _| Some(s.to_string())).map(|o| o.len()).unwrap_or(0);
            }
            let e = t.elapsed().as_secs_f64() / iters as f64;
            println!("rewrite_esm: {:.2} ms/iter ({:.0} MB/s)", e * 1e3, mb / e);
            let t = Instant::now();
            for _ in 0..iters {
                n += analyze_cjs(&src).exports.len();
            }
            let e = t.elapsed().as_secs_f64() / iters as f64;
            println!("analyze_cjs: {:.2} ms/iter ({:.0} MB/s)", e * 1e3, mb / e);
            let t = Instant::now();
            for _ in 0..iters {
                n += rewrite_cjs(&src).len();
            }
            let e = t.elapsed().as_secs_f64() / iters as f64;
            println!("rewrite_cjs: {:.2} ms/iter ({:.0} MB/s) [{}]", e * 1e3, mb / e, n);
        }
        _ => {
            eprintln!("usage: jsmod_dump analyze|rewrite|rewrite-cjs|bench ...");
            std::process::exit(1);
        }
    }
}
