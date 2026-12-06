// WASI preview1 test program for node:wasi (tests/e2e/compat/wasi). Rebuild with:
//   rustc --edition 2021 -O -C strip=symbols --target wasm32-wasip1 prog.rs -o prog.wasm && base64 -w0 prog.wasm > prog.wasm.b64
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    println!("args: {:?}", args);
    println!("env WASI_TEST={:?} missing={:?}", std::env::var("WASI_TEST").ok(), std::env::var("NOPE").ok());

    // files
    fs::create_dir("/sandbox/out").unwrap();
    fs::write("/sandbox/out/a.txt", "hello").unwrap();
    let mut f = OpenOptions::new().append(true).open("/sandbox/out/a.txt").unwrap();
    f.write_all(b" world").unwrap();
    drop(f);
    println!("read: {:?}", fs::read_to_string("/sandbox/out/a.txt").unwrap());
    let mut f = OpenOptions::new().read(true).write(true).open("/sandbox/out/a.txt").unwrap();
    f.seek(SeekFrom::Start(6)).unwrap();
    let mut s = String::new();
    f.read_to_string(&mut s).unwrap();
    println!("after seek: {:?} pos={}", s, f.stream_position().unwrap());
    f.seek(SeekFrom::End(-5)).unwrap();
    f.write_all(b"WORLD!").unwrap();
    f.set_len(8).unwrap();
    drop(f);
    println!("rewritten: {:?}", fs::read_to_string("/sandbox/out/a.txt").unwrap());
    let md = fs::metadata("/sandbox/out/a.txt").unwrap();
    println!("metadata: len={} file={} dir={}", md.len(), md.is_file(), md.is_dir());
    let mtime = md.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_secs();
    println!("mtime recent: {}", mtime > 1_600_000_000);

    // directories
    fs::create_dir_all("/sandbox/out/nested/deeper").unwrap();
    fs::write("/sandbox/out/b.bin", [0u8, 1, 2, 255]).unwrap();
    let mut names: Vec<String> = fs::read_dir("/sandbox/out")
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            let t = e.file_type().unwrap();
            format!("{}:{}", e.file_name().to_string_lossy(), if t.is_dir() { "dir" } else { "file" })
        })
        .collect();
    names.sort();
    println!("readdir: {:?}", names);
    println!("bytes: {:?}", fs::read("/sandbox/out/b.bin").unwrap());

    // symlinks
    #[allow(deprecated)]
    fs::soft_link("a.txt", "/sandbox/out/link").unwrap();
    println!("readlink: {:?}", fs::read_link("/sandbox/out/link").unwrap());
    println!("via link: {:?}", fs::read_to_string("/sandbox/out/link").unwrap());
    println!("link is symlink: {}", fs::symlink_metadata("/sandbox/out/link").unwrap().file_type().is_symlink());

    // rename / remove / errors
    fs::rename("/sandbox/out/b.bin", "/sandbox/out/c.bin").unwrap();
    println!("renamed: {} {}", fs::metadata("/sandbox/out/b.bin").is_err(), fs::metadata("/sandbox/out/c.bin").is_ok());
    fs::remove_file("/sandbox/out/c.bin").unwrap();
    fs::remove_file("/sandbox/out/link").unwrap();
    fs::remove_dir("/sandbox/out/nested/deeper").unwrap();
    println!("missing: {:?}", fs::read("/sandbox/nope.txt").unwrap_err().kind());
    println!("exists: {:?}", fs::create_dir("/sandbox/out").unwrap_err().kind());
    println!("not empty: {:?}", fs::remove_dir("/sandbox/out").unwrap_err().raw_os_error());
    println!("escape: {:?}", fs::read("/sandbox/../secret.txt").unwrap_err().raw_os_error());
    println!("outside preopen: {:?}", fs::read("/elsewhere/secret.txt").unwrap_err().kind());

    // clocks, sleep, randomness
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    println!("realtime sane: {}", now > 1_600_000_000);
    let t = Instant::now();
    std::thread::sleep(Duration::from_millis(30));
    println!("slept: {}", t.elapsed() >= Duration::from_millis(25));
    let m: HashMap<u8, u8> = HashMap::new(); // RandomState seeds from random_get
    println!("random ok: {}", m.is_empty());

    eprintln!("to stderr");
    std::io::stdout().flush().unwrap();
    std::process::exit(3);
}
