//! Minimal tar (ustar / pax / GNU long names) reader and gzip decoding.

use std::io::Read;
use std::ops::Range;

#[derive(Debug, Clone)]
pub struct TarEntry {
    pub path: String,
    /// b'0' file, b'5' dir, b'2' symlink, b'1' hardlink
    pub kind: u8,
    pub mode: u32,
    /// File contents: a range of the archive passed to `untar` (no copy is made).
    pub data: Range<usize>,
    pub link: String,
}

pub fn is_gzip(data: &[u8]) -> bool {
    data.len() >= 18 && data[0] == 0x1f && data[1] == 0x8b
}

/// Incremental gzip decoder: `step()` inflates a bounded amount per call, so a caller on the
/// browser's main thread can yield between steps instead of freezing the page on big archives.
pub struct Gunzip<'a> {
    dec: flate2::read::MultiGzDecoder<&'a [u8]>,
    out: Vec<u8>,
}

impl<'a> Gunzip<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        // The trailer holds the uncompressed size (ISIZE, mod 2^32, of the last member):
        // allocating it up front avoids growing (copying, zero-filling) a 100+ MB buffer.
        let n = data.len();
        let isize =
            if n >= 4 { u32::from_le_bytes([data[n - 4], data[n - 3], data[n - 2], data[n - 1]]) as usize } else { 0 };
        let hint = if isize >= n / 2 && isize / 1100 <= n { isize } else { n * 4 };
        Gunzip { dec: flate2::read::MultiGzDecoder::new(data), out: Vec::with_capacity(hint) }
    }

    /// Inflate up to `max` more bytes. Returns false once the archive is fully decoded.
    pub fn step(&mut self, max: u64) -> Result<bool, String> {
        let n = (&mut self.dec).take(max).read_to_end(&mut self.out).map_err(|e| format!("gunzip: {}", e))?;
        Ok(n as u64 == max)
    }

    pub fn finish(self) -> Vec<u8> {
        self.out
    }
}

pub fn gunzip(data: &[u8]) -> Result<Vec<u8>, String> {
    if !is_gzip(data) {
        return Ok(data.to_vec()); // not compressed
    }
    let mut g = Gunzip::new(data);
    while g.step(u64::MAX)? {}
    Ok(g.finish())
}

fn parse_octal(b: &[u8]) -> u64 {
    if !b.is_empty() && b[0] & 0x80 != 0 {
        // base-256
        let mut v: u64 = (b[0] & 0x7f) as u64;
        for &x in &b[1..] {
            v = (v << 8) | x as u64;
        }
        return v;
    }
    let s: String = b.iter().take_while(|&&c| c != 0).map(|&c| c as char).collect();
    u64::from_str_radix(s.trim(), 8).unwrap_or(0)
}

fn cstr(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).into_owned()
}

fn parse_pax(data: &[u8]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < data.len() {
        let sp = match data[i..].iter().position(|&c| c == b' ') {
            Some(p) => i + p,
            None => break,
        };
        let len: usize = String::from_utf8_lossy(&data[i..sp]).parse().unwrap_or(0);
        if len == 0 || i + len > data.len() {
            break;
        }
        let rec = &data[sp + 1..i + len];
        let rec = rec.strip_suffix(b"\n").unwrap_or(rec);
        if let Some(eq) = rec.iter().position(|&c| c == b'=') {
            out.push((
                String::from_utf8_lossy(&rec[..eq]).into_owned(),
                String::from_utf8_lossy(&rec[eq + 1..]).into_owned(),
            ));
        }
        i += len;
    }
    out
}

pub fn untar(data: &[u8]) -> Result<Vec<TarEntry>, String> {
    let mut entries = Vec::new();
    let mut i = 0;
    let mut long_name: Option<String> = None;
    let mut long_link: Option<String> = None;
    let mut pax_path: Option<String> = None;
    let mut pax_link: Option<String> = None;
    while i + 512 <= data.len() {
        let h = &data[i..i + 512];
        if h.iter().all(|&b| b == 0) {
            break;
        }
        let size = parse_octal(&h[124..136]) as usize;
        let kind = if h[156] == 0 { b'0' } else { h[156] };
        let mode = parse_octal(&h[100..108]) as u32;
        let body_start = i + 512;
        let body_end = body_start + size;
        if body_end > data.len() {
            return Err("tar: truncated archive".into());
        }
        let body = &data[body_start..body_end];
        i = body_start + size.div_ceil(512) * 512;
        match kind {
            b'L' => {
                long_name = Some(cstr(body));
                continue;
            }
            b'K' => {
                long_link = Some(cstr(body));
                continue;
            }
            b'x' => {
                for (k, v) in parse_pax(body) {
                    match k.as_str() {
                        "path" => pax_path = Some(v),
                        "linkpath" => pax_link = Some(v),
                        _ => {}
                    }
                }
                continue;
            }
            b'g' => continue,
            _ => {}
        }
        let mut name = cstr(&h[0..100]);
        let magic = &h[257..263];
        if magic.starts_with(b"ustar") {
            let prefix = cstr(&h[345..500]);
            if !prefix.is_empty() {
                name = format!("{}/{}", prefix, name);
            }
        }
        if let Some(n) = long_name.take() {
            name = n;
        }
        if let Some(n) = pax_path.take() {
            name = n;
        }
        let mut link = cstr(&h[157..257]);
        if let Some(l) = long_link.take() {
            link = l;
        }
        if let Some(l) = pax_link.take() {
            link = l;
        }
        let kind = match kind {
            b'7' => b'0',
            k => k,
        };
        entries.push(TarEntry {
            path: name,
            kind,
            mode,
            data: if kind == b'0' { body_start..body_end } else { 0..0 },
            link,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(name: &str, size: usize, kind: u8) -> Vec<u8> {
        let mut h = vec![0u8; 512];
        h[..name.len()].copy_from_slice(name.as_bytes());
        let mode = b"0000644\0";
        h[100..108].copy_from_slice(mode);
        let sz = format!("{:011o}\0", size);
        h[124..136].copy_from_slice(sz.as_bytes());
        h[156] = kind;
        h[257..263].copy_from_slice(b"ustar\0");
        h
    }

    #[test]
    fn roundtrip() {
        let mut tar = header("package/index.js", 5, b'0');
        tar.extend_from_slice(b"hello");
        tar.extend(vec![0u8; 512 - 5]);
        let pax_rec = "29 path=package/very/long.js\n";
        tar.extend(header("PaxHeader", pax_rec.len(), b'x'));
        tar.extend_from_slice(pax_rec.as_bytes());
        tar.extend(vec![0u8; 512 - pax_rec.len()]);
        tar.extend(header("ignored", 0, b'0'));
        tar.extend(vec![0u8; 1024]);
        let e = untar(&tar).unwrap();
        assert_eq!(e.len(), 2);
        assert_eq!(e[0].path, "package/index.js");
        assert_eq!(&tar[e[0].data.clone()], b"hello");
        assert_eq!(e[1].path, "package/very/long.js");
    }

    #[test]
    fn gunzip_in_steps() {
        use std::io::Write;
        let raw: Vec<u8> = (0..300_000u32).flat_map(|i| (i % 251).to_le_bytes()).collect();
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        enc.write_all(&raw).unwrap();
        let gz = enc.finish().unwrap();
        let mut g = Gunzip::new(&gz);
        let mut steps = 0;
        while g.step(100_000).unwrap() {
            steps += 1;
        }
        assert!(steps >= 10, "{steps}");
        assert_eq!(g.finish(), raw);
        assert_eq!(gunzip(&gz).unwrap(), raw);
        assert_eq!(gunzip(b"plain").unwrap(), b"plain");
    }
}
