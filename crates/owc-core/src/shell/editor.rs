//! Interactive line editor for `jsh` (raw-mode TTY, emacs-style keys, history, completion).

use crate::kernel::io::Tty;
use crate::kernel::Kernel;
use std::rc::Rc;

fn visible_width(s: &str) -> usize {
    let mut w = 0;
    let mut in_esc = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if in_esc {
            if c.is_ascii_alphabetic() {
                in_esc = false;
            }
            continue;
        }
        if c == '\x1b' {
            in_esc = true;
            if chars.peek() == Some(&'[') {
                chars.next();
            }
            continue;
        }
        w += 1;
    }
    w
}

enum Key {
    Char(char),
    Enter,
    Backspace,
    Delete,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    WordLeft,
    WordRight,
    Tab,
    CtrlC,
    CtrlD,
    CtrlL,
    CtrlU,
    CtrlK,
    CtrlW,
    Paste(String),
    Ignore,
}

/// Decode as many complete keys as possible from `buf`, leaving partial sequences.
fn decode(buf: &mut Vec<u8>) -> Vec<Key> {
    let mut keys = Vec::new();
    let mut i = 0;
    while i < buf.len() {
        let b = buf[i];
        match b {
            0x1b => {
                // bracketed paste
                if buf[i..].starts_with(b"\x1b[200~") {
                    if let Some(end) = find(&buf[i + 6..], b"\x1b[201~") {
                        let text = String::from_utf8_lossy(&buf[i + 6..i + 6 + end]).to_string();
                        keys.push(Key::Paste(text));
                        i += 6 + end + 6;
                        continue;
                    }
                    break;
                }
                if i + 1 >= buf.len() {
                    break;
                }
                match buf[i + 1] {
                    b'[' | b'O' => {
                        let mut j = i + 2;
                        while j < buf.len() && !(0x40..=0x7e).contains(&buf[j]) {
                            j += 1;
                        }
                        if j >= buf.len() {
                            break;
                        }
                        let seq = &buf[i + 2..=j];
                        keys.push(match seq {
                            b"A" => Key::Up,
                            b"B" => Key::Down,
                            b"C" => Key::Right,
                            b"D" => Key::Left,
                            b"H" | b"1~" | b"7~" => Key::Home,
                            b"F" | b"4~" | b"8~" => Key::End,
                            b"3~" => Key::Delete,
                            b"1;5C" | b"1;3C" => Key::WordRight,
                            b"1;5D" | b"1;3D" => Key::WordLeft,
                            _ => Key::Ignore,
                        });
                        i = j + 1;
                    }
                    b'b' => {
                        keys.push(Key::WordLeft);
                        i += 2;
                    }
                    b'f' => {
                        keys.push(Key::WordRight);
                        i += 2;
                    }
                    0x7f => {
                        keys.push(Key::CtrlW);
                        i += 2;
                    }
                    _ => {
                        keys.push(Key::Ignore);
                        i += 2;
                    }
                }
            }
            b'\r' | b'\n' => {
                keys.push(Key::Enter);
                i += 1;
                if b == b'\r' && buf.get(i) == Some(&b'\n') {
                    i += 1;
                }
            }
            0x7f | 0x08 => {
                keys.push(Key::Backspace);
                i += 1;
            }
            0x09 => {
                keys.push(Key::Tab);
                i += 1;
            }
            0x01 => {
                keys.push(Key::Home);
                i += 1;
            }
            0x05 => {
                keys.push(Key::End);
                i += 1;
            }
            0x02 => {
                keys.push(Key::Left);
                i += 1;
            }
            0x06 => {
                keys.push(Key::Right);
                i += 1;
            }
            0x10 => {
                keys.push(Key::Up);
                i += 1;
            }
            0x0e => {
                keys.push(Key::Down);
                i += 1;
            }
            0x03 => {
                keys.push(Key::CtrlC);
                i += 1;
            }
            0x04 => {
                keys.push(Key::CtrlD);
                i += 1;
            }
            0x0c => {
                keys.push(Key::CtrlL);
                i += 1;
            }
            0x15 => {
                keys.push(Key::CtrlU);
                i += 1;
            }
            0x0b => {
                keys.push(Key::CtrlK);
                i += 1;
            }
            0x17 => {
                keys.push(Key::CtrlW);
                i += 1;
            }
            c if c < 0x20 => {
                keys.push(Key::Ignore);
                i += 1;
            }
            _ => {
                let len = match b {
                    0..=0x7f => 1,
                    0xc0..=0xdf => 2,
                    0xe0..=0xef => 3,
                    _ => 4,
                };
                if i + len > buf.len() {
                    break;
                }
                let s = String::from_utf8_lossy(&buf[i..i + len]).to_string();
                for c in s.chars() {
                    keys.push(Key::Char(c));
                }
                i += len;
            }
        }
    }
    buf.drain(..i);
    keys
}

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).position(|w| w == n)
}

struct State<'a> {
    tty: &'a Rc<Tty>,
    prompt: &'a str,
    line: Vec<char>,
    cursor: usize,
}

impl State<'_> {
    fn redraw(&self) {
        let text: String = self.line.iter().collect();
        let mut out = format!("\r{}{}\x1b[K", self.prompt, text);
        let back = self.line.len() - self.cursor;
        if back > 0 {
            out.push_str(&format!("\x1b[{}D", back));
        }
        self.tty.write(out.as_bytes());
    }
    fn insert(&mut self, s: &str) {
        for c in s.chars() {
            if c == '\r' {
                continue;
            }
            self.line.insert(self.cursor, if c == '\n' { ' ' } else { c });
            self.cursor += 1;
        }
    }
}

/// Read one line. Returns `None` on EOF (Ctrl+D on empty line), `Some("\u{3}")` on Ctrl+C.
pub async fn read_line(
    _k: &Kernel,
    tty: &Rc<Tty>,
    prompt: &str,
    history: &[String],
    complete: &dyn Fn(&str, usize) -> Vec<String>,
) -> Option<String> {
    tty.set_raw(true);
    let _ = visible_width(prompt);
    tty.write(prompt.as_bytes());
    let mut st = State { tty, prompt, line: Vec::new(), cursor: 0 };
    let mut hist_idx = history.len();
    let mut saved_line: Vec<char> = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut last_was_tab = false;
    loop {
        let data = tty.read(4096).await;
        if data.is_empty() {
            if st.line.is_empty() {
                return None;
            }
            continue;
        }
        pending.extend(data);
        for key in decode(&mut pending) {
            let was_tab = last_was_tab;
            last_was_tab = false;
            match key {
                Key::Char(c) => {
                    st.insert(&c.to_string());
                    if st.cursor == st.line.len() {
                        let mut b = [0u8; 4];
                        tty.write(c.encode_utf8(&mut b).as_bytes());
                    } else {
                        st.redraw();
                    }
                }
                Key::Paste(text) => {
                    st.insert(&text);
                    st.redraw();
                }
                Key::Enter => {
                    tty.write(b"\r\n");
                    return Some(st.line.iter().collect());
                }
                Key::Backspace => {
                    if st.cursor > 0 {
                        st.cursor -= 1;
                        st.line.remove(st.cursor);
                        if st.cursor == st.line.len() {
                            tty.write(b"\x08 \x08");
                        } else {
                            st.redraw();
                        }
                    }
                }
                Key::Delete => {
                    if st.cursor < st.line.len() {
                        st.line.remove(st.cursor);
                        st.redraw();
                    }
                }
                Key::Left => {
                    if st.cursor > 0 {
                        st.cursor -= 1;
                        tty.write(b"\x1b[D");
                    }
                }
                Key::Right => {
                    if st.cursor < st.line.len() {
                        st.cursor += 1;
                        tty.write(b"\x1b[C");
                    }
                }
                Key::Home => {
                    st.cursor = 0;
                    st.redraw();
                }
                Key::End => {
                    st.cursor = st.line.len();
                    st.redraw();
                }
                Key::WordLeft => {
                    while st.cursor > 0 && st.line[st.cursor - 1] == ' ' {
                        st.cursor -= 1;
                    }
                    while st.cursor > 0 && st.line[st.cursor - 1] != ' ' {
                        st.cursor -= 1;
                    }
                    st.redraw();
                }
                Key::WordRight => {
                    while st.cursor < st.line.len() && st.line[st.cursor] == ' ' {
                        st.cursor += 1;
                    }
                    while st.cursor < st.line.len() && st.line[st.cursor] != ' ' {
                        st.cursor += 1;
                    }
                    st.redraw();
                }
                Key::Up => {
                    if hist_idx > 0 {
                        if hist_idx == history.len() {
                            saved_line = st.line.clone();
                        }
                        hist_idx -= 1;
                        st.line = history[hist_idx].chars().map(|c| if c == '\n' { ' ' } else { c }).collect();
                        st.cursor = st.line.len();
                        st.redraw();
                    }
                }
                Key::Down => {
                    if hist_idx < history.len() {
                        hist_idx += 1;
                        st.line = if hist_idx == history.len() {
                            saved_line.clone()
                        } else {
                            history[hist_idx].chars().collect()
                        };
                        st.cursor = st.line.len();
                        st.redraw();
                    }
                }
                Key::CtrlC => {
                    tty.write(b"^C\r\n");
                    return Some("\u{3}".into());
                }
                Key::CtrlD => {
                    if st.line.is_empty() {
                        tty.write(b"\r\n");
                        return None;
                    }
                    if st.cursor < st.line.len() {
                        st.line.remove(st.cursor);
                        st.redraw();
                    }
                }
                Key::CtrlL => {
                    tty.write(b"\x1b[H\x1b[2J");
                    st.redraw();
                }
                Key::CtrlU => {
                    st.line.drain(..st.cursor);
                    st.cursor = 0;
                    st.redraw();
                }
                Key::CtrlK => {
                    st.line.truncate(st.cursor);
                    st.redraw();
                }
                Key::CtrlW => {
                    let end = st.cursor;
                    while st.cursor > 0 && st.line[st.cursor - 1] == ' ' {
                        st.cursor -= 1;
                    }
                    while st.cursor > 0 && st.line[st.cursor - 1] != ' ' {
                        st.cursor -= 1;
                    }
                    st.line.drain(st.cursor..end);
                    st.redraw();
                }
                Key::Tab => {
                    let line: String = st.line.iter().collect();
                    let cands = complete(&line, st.cursor);
                    let before: String = st.line[..st.cursor].iter().collect();
                    let word_start = before.rfind([' ', '\t', '|', ';', '&', '<', '>']).map(|i| i + 1).unwrap_or(0);
                    let word = &before[word_start..];
                    let word_chars = word.chars().count();
                    if cands.len() == 1 {
                        let rest: String = cands[0].chars().skip(word_chars).collect();
                        st.insert(&rest);
                        st.redraw();
                    } else if cands.len() > 1 {
                        let common = common_prefix(&cands);
                        if common.chars().count() > word_chars {
                            let rest: String = common.chars().skip(word_chars).collect();
                            st.insert(&rest);
                            st.redraw();
                        } else if was_tab || cands.len() <= 40 {
                            let names: Vec<String> = cands
                                .iter()
                                .map(|c| {
                                    let c = c.trim_end();
                                    let base = c.trim_end_matches('/').rsplit('/').next().unwrap_or(c);
                                    if c.ends_with('/') {
                                        format!("{}/", base)
                                    } else {
                                        base.to_string()
                                    }
                                })
                                .collect();
                            let width = names.iter().map(|n| n.chars().count()).max().unwrap_or(0) + 2;
                            let cols = (tty.cols.get() as usize / width.max(1)).max(1);
                            let mut out = String::from("\r\n");
                            for (i, n) in names.iter().enumerate() {
                                out.push_str(&format!("{:<w$}", n, w = width));
                                if (i + 1) % cols == 0 {
                                    out.push_str("\r\n");
                                }
                            }
                            if !names.len().is_multiple_of(cols) {
                                out.push_str("\r\n");
                            }
                            tty.write(out.as_bytes());
                            st.redraw();
                        }
                        last_was_tab = true;
                    }
                }
                Key::Ignore => {}
            }
        }
    }
}

fn common_prefix(v: &[String]) -> String {
    let mut prefix: Vec<char> = v[0].chars().collect();
    for s in &v[1..] {
        let cs: Vec<char> = s.chars().collect();
        let n = prefix.iter().zip(cs.iter()).take_while(|(a, b)| a == b).count();
        prefix.truncate(n);
    }
    prefix.iter().collect::<String>().trim_end().to_string()
}
