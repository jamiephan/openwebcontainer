//! Shared low-level helpers: character classes, JS string literal decoding,
//! JSON-style string encoding.

/// ASCII identifier-part byte (also `$`, `_`). Does not include `\` or non-ASCII.
#[inline]
pub(crate) fn is_ascii_ident_part(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'$' || b == b'_'
}

/// ECMAScript IdentifierStart (approximation for non-ASCII: Unicode Alphabetic).
#[inline]
pub(crate) fn is_ident_start(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_alphabetic() || c == '$' || c == '_'
    } else {
        (c as u32) >= 0xAA && c.is_alphabetic()
    }
}

/// ECMAScript IdentifierPart (approximation for non-ASCII: Unicode alphanumeric,
/// combining diacritical marks, ZWNJ/ZWJ, connector punctuation).
#[inline]
pub(crate) fn is_ident_part(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_alphanumeric() || c == '$' || c == '_'
    } else {
        let u = c as u32;
        (u >= 0xAA && c.is_alphanumeric())
            || (0x300..=0x36F).contains(&u)
            || (0x1AB0..=0x1AFF).contains(&u)
            || (0x1DC0..=0x1DFF).contains(&u)
            || (0x20D0..=0x20FF).contains(&u)
            || (0xFE20..=0xFE2F).contains(&u)
            || u == 0x200C
            || u == 0x200D
            || u == 0x203F
            || u == 0x2040
            || u == 0x2054
            || u == 0xFE33
            || u == 0xFE34
            || (0xFE4D..=0xFE4F).contains(&u)
            || u == 0xFF3F
    }
}

/// Decode the UTF-8 char starting at byte `i` (must be a char boundary or
/// at least a lead byte). Returns (char, byte_len). Invalid sequences yield
/// U+FFFD with length 1.
#[inline]
pub(crate) fn decode_char_at(src: &[u8], i: usize) -> (char, usize) {
    let b0 = src[i];
    if b0 < 0x80 {
        return (b0 as char, 1);
    }
    let len = if b0 >= 0xF0 {
        4
    } else if b0 >= 0xE0 {
        3
    } else if b0 >= 0xC0 {
        2
    } else {
        return ('\u{FFFD}', 1);
    };
    if i + len > src.len() {
        return ('\u{FFFD}', 1);
    }
    match std::str::from_utf8(&src[i..i + len]) {
        Ok(s) => (s.chars().next().unwrap_or('\u{FFFD}'), len),
        Err(_) => ('\u{FFFD}', 1),
    }
}

/// Byte length of a non-ASCII JS WhiteSpace / LineTerminator code point at `i`,
/// or 0 if there is none.
#[inline]
pub(crate) fn unicode_ws_len(src: &[u8], i: usize) -> usize {
    let b0 = src[i];
    if b0 < 0x80 {
        return 0;
    }
    let b1 = src.get(i + 1).copied().unwrap_or(0);
    let b2 = src.get(i + 2).copied().unwrap_or(0);
    match b0 {
        // U+00A0 NBSP
        0xC2 if b1 == 0xA0 => 2,
        // U+1680
        0xE1 if b1 == 0x9A && b2 == 0x80 => 3,
        0xE2 => {
            // U+2000..U+200A, U+2028, U+2029, U+202F
            if b1 == 0x80 && ((0x80..=0x8A).contains(&b2) || b2 == 0xA8 || b2 == 0xA9 || b2 == 0xAF) {
                3
            } else if b1 == 0x81 && b2 == 0x9F {
                // U+205F
                3
            } else {
                0
            }
        }
        // U+3000
        0xE3 if b1 == 0x80 && b2 == 0x80 => 3,
        // U+FEFF
        0xEF if b1 == 0xBB && b2 == 0xBF => 3,
        _ => 0,
    }
}

/// Is there a U+2028 / U+2029 line separator at `i`?
#[inline]
pub(crate) fn is_unicode_line_sep(src: &[u8], i: usize) -> bool {
    src[i] == 0xE2
        && src.get(i + 1) == Some(&0x80)
        && matches!(src.get(i + 2), Some(&0xA8) | Some(&0xA9))
}

fn hex_val(b: u8) -> Option<u32> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as u32),
        b'a'..=b'f' => Some((b - b'a' + 10) as u32),
        b'A'..=b'F' => Some((b - b'A' + 10) as u32),
        _ => None,
    }
}

fn push_cp(out: &mut Vec<u16>, cp: u32) {
    if cp < 0x10000 {
        out.push(cp as u16);
    } else {
        let c = cp - 0x10000;
        out.push(0xD800 | (c >> 10) as u16);
        out.push(0xDC00 | (c & 0x3FF) as u16);
    }
}

/// Decode a quoted JS string literal (`lit` includes both quotes) into UTF-16
/// code units, following ECMA-262 escape semantics (as cjs-module-lexer's
/// `scanStringLiteral`). Returns Err on malformed escapes / raw line breaks /
/// missing closing quote.
pub(crate) fn decode_string_utf16(lit: &[u8]) -> Result<Vec<u16>, ()> {
    if lit.is_empty() {
        return Err(());
    }
    let quote = lit[0];
    let mut out: Vec<u16> = Vec::with_capacity(lit.len());
    let mut i = 1;
    while i < lit.len() {
        let b = lit[i];
        if b == quote {
            return Ok(out);
        }
        match b {
            b'\\' => {
                i += 1;
                if i >= lit.len() {
                    return Err(());
                }
                let e = lit[i];
                match e {
                    b'\r' => {
                        i += 1;
                        if lit.get(i) == Some(&b'\n') {
                            i += 1;
                        }
                    }
                    b'\n' => i += 1,
                    b'r' => {
                        out.push(13);
                        i += 1
                    }
                    b'n' => {
                        out.push(10);
                        i += 1
                    }
                    b't' => {
                        out.push(9);
                        i += 1
                    }
                    b'b' => {
                        out.push(8);
                        i += 1
                    }
                    b'f' => {
                        out.push(12);
                        i += 1
                    }
                    b'v' => {
                        out.push(11);
                        i += 1
                    }
                    b'x' => {
                        let a = lit.get(i + 1).and_then(|&c| hex_val(c)).ok_or(())?;
                        let b2 = lit.get(i + 2).and_then(|&c| hex_val(c)).ok_or(())?;
                        out.push((a * 16 + b2) as u16);
                        i += 3;
                    }
                    b'u' => {
                        i += 1;
                        let mut cp: u32 = 0;
                        if lit.get(i) == Some(&b'{') {
                            i += 1;
                            let mut any = false;
                            loop {
                                let c = *lit.get(i).ok_or(())?;
                                if c == b'}' {
                                    break;
                                }
                                cp = cp * 16 + hex_val(c).ok_or(())?;
                                if cp > 0x10FFFF {
                                    return Err(());
                                }
                                any = true;
                                i += 1;
                            }
                            if !any {
                                return Err(());
                            }
                            i += 1;
                        } else {
                            for _ in 0..4 {
                                cp = cp * 16 + lit.get(i).and_then(|&c| hex_val(c)).ok_or(())?;
                                i += 1;
                            }
                        }
                        push_cp(&mut out, cp);
                    }
                    b'0'..=b'7' => {
                        let mut to_read = if e <= b'3' { 2 } else { 1 };
                        let mut v = (e - b'0') as u32;
                        i += 1;
                        while to_read > 0 {
                            match lit.get(i) {
                                Some(&c) if (b'0'..=b'7').contains(&c) => {
                                    v = v * 8 + (c - b'0') as u32;
                                    i += 1;
                                    to_read -= 1;
                                }
                                _ => break,
                            }
                        }
                        out.push(v as u16);
                    }
                    _ if e >= 0x80 => {
                        let (c, l) = decode_char_at(lit, i);
                        i += l;
                        // line continuation with LS / PS
                        if c != '\u{2028}' && c != '\u{2029}' {
                            push_cp(&mut out, c as u32);
                        }
                    }
                    _ => {
                        out.push(e as u16);
                        i += 1;
                    }
                }
            }
            b'\r' | b'\n' => return Err(()),
            _ if b < 0x80 => {
                out.push(b as u16);
                i += 1;
            }
            _ => {
                let (c, l) = decode_char_at(lit, i);
                push_cp(&mut out, c as u32);
                i += l;
            }
        }
    }
    Err(())
}

/// Decode a string literal strictly: lone surrogates => None (cjs-module-lexer semantics).
pub(crate) fn decode_string_strict(lit: &[u8]) -> Option<String> {
    let u = decode_string_utf16(lit).ok()?;
    String::from_utf16(&u).ok()
}

/// Decode a string literal leniently: lone surrogates => U+FFFD. Err on malformed escapes.
pub(crate) fn decode_string_lossy(lit: &[u8]) -> Result<String, ()> {
    let u = decode_string_utf16(lit)?;
    Ok(String::from_utf16_lossy(&u))
}

/// Encode `s` as a JSON-style double-quoted string literal (also valid JS).
pub(crate) fn json_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 || c as u32 == 0x7F => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Option<String> {
        decode_string_strict(s.as_bytes())
    }

    #[test]
    fn decode_basic() {
        assert_eq!(d("'abc'").as_deref(), Some("abc"));
        assert_eq!(d("\"a\\\"b\"").as_deref(), Some("a\"b"));
        assert_eq!(d("'\\x41\\u0042\\u{43}'").as_deref(), Some("ABC"));
        assert_eq!(d("'a\\\nb'").as_deref(), Some("ab"));
        assert_eq!(d("'a\\\r\nb'").as_deref(), Some("ab"));
        assert_eq!(d("'\\''").as_deref(), Some("'"));
        assert_eq!(d("'\\101'").as_deref(), Some("A"));
        assert_eq!(d("'\\0'").as_deref(), Some("\0"));
        assert_eq!(d("'\\uD83D\\uDE00'").as_deref(), Some("\u{1F600}"));
        assert_eq!(d("'\\uD83D'"), None);
        assert_eq!(d("'\\xZZ'"), None);
        assert_eq!(d("'a\nb'"), None);
        assert_eq!(d("'héllo\u{2028}'").as_deref(), Some("héllo\u{2028}"));
        assert_eq!(d("'a\\\u{2028}b'").as_deref(), Some("ab"));
        assert_eq!(d("'\\q'").as_deref(), Some("q"));
    }

    #[test]
    fn json_quote_works() {
        assert_eq!(json_quote("a\"b\\c\nd"), "\"a\\\"b\\\\c\\nd\"");
        assert_eq!(json_quote("\u{1}é"), "\"\\u0001é\"");
    }

    #[test]
    fn unicode_ws() {
        let s = "\u{a0}\u{2028}\u{feff}\u{3000}x".as_bytes();
        assert_eq!(unicode_ws_len(s, 0), 2);
        assert_eq!(unicode_ws_len(s, 2), 3);
        assert_eq!(unicode_ws_len(s, 5), 3);
        assert_eq!(unicode_ws_len(s, 8), 3);
        assert_eq!(unicode_ws_len("à".as_bytes(), 0), 0);
    }
}
