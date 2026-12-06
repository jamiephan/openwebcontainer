//! Differential test against es-module-lexer / cjs-module-lexer over a corpus
//! of real npm package files. SKIPPED (passes trivially) unless all of these
//! exist:
//!
//! * `node` on PATH
//! * the oracle: `npm install --prefix /tmp/jsmod-oracle es-module-lexer cjs-module-lexer`
//!   (override with `OWC_JSMOD_ORACLE`)
//! * a corpus of extracted npm tarballs in `/tmp/jsmod-corpus/pkgs`
//!   (override with `OWC_JSMOD_CORPUS`; see `scripts/differential.mjs` for setup)
//!
//! Results are computed here with the library, written as JSON lines, and
//! compared by `scripts/differential.mjs --mine-jsonl ... --assert 99.9`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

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

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            walk(&p, out);
        } else if ft.is_file() {
            let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if (n.ends_with(".js") || n.ends_with(".mjs") || n.ends_with(".cjs"))
                && !n.ends_with(".d.js")
                && std::fs::metadata(&p).map(|m| m.len() < 20_000_000).unwrap_or(false)
            {
                out.push(p);
            }
        }
    }
}

fn line_for(path: &str, src: &str) -> String {
    let esm = match analyze_esm(src) {
        Ok(a) => {
            let imps: Vec<String> = a
                .imports
                .iter()
                .map(|r| {
                    let k = match r.kind {
                        ImportKind::Static => "static",
                        ImportKind::ExportFrom => "export",
                        ImportKind::DynamicLiteral => "dynamic",
                    };
                    format!("[{},{}]", q(k), q(&r.specifier))
                })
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
    let c = analyze_cjs(src);
    let ex: Vec<String> = c.exports.iter().map(|s| q(s)).collect();
    let re: Vec<String> = c.reexports.iter().map(|s| q(s)).collect();
    format!(
        "{{\"file\":{},\"esm\":{},\"cjs\":{{\"exports\":[{}],\"reexports\":[{}]}}}}",
        q(path),
        esm,
        ex.join(","),
        re.join(",")
    )
}

#[test]
fn differential_against_node_lexers() {
    let oracle = std::env::var("OWC_JSMOD_ORACLE").unwrap_or_else(|_| "/tmp/jsmod-oracle".into());
    let corpus = std::env::var("OWC_JSMOD_CORPUS").unwrap_or_else(|_| "/tmp/jsmod-corpus/pkgs".into());
    let have_oracle = Path::new(&oracle).join("node_modules/cjs-module-lexer/lexer.js").exists()
        && Path::new(&oracle).join("node_modules/es-module-lexer/dist/lexer.js").exists();
    let have_node = Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false);
    if !have_oracle || !have_node || !Path::new(&corpus).is_dir() {
        eprintln!("skipping differential test (oracle at {oracle}, corpus at {corpus}, or node missing)");
        return;
    }
    let mut files = Vec::new();
    walk(Path::new(&corpus), &mut files);
    files.sort();
    if files.is_empty() {
        eprintln!("skipping differential test: empty corpus");
        return;
    }
    let out_path = std::env::temp_dir().join(format!("owc-jsmod-mine-{}.jsonl", std::process::id()));
    {
        let mut out = std::io::BufWriter::new(std::fs::File::create(&out_path).unwrap());
        for f in &files {
            let Ok(bytes) = std::fs::read(f) else { continue };
            let src = String::from_utf8_lossy(&bytes);
            let p = f.to_string_lossy();
            writeln!(out, "{}", line_for(&p, &src)).unwrap();
        }
    }
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("scripts/differential.mjs");
    let st = Command::new("node")
        .arg(&script)
        .arg("--oracle")
        .arg(&oracle)
        .arg("--mine-jsonl")
        .arg(&out_path)
        .arg("--assert")
        .arg("99.9")
        .status()
        .expect("run node");
    let _ = std::fs::remove_file(&out_path);
    assert!(st.success(), "differential agreement below threshold; see /tmp/jsmod-diff-report.txt");
}
