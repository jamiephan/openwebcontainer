//! Kernel I/O objects: pipes, TTYs, file handles and host output sinks.

use super::host::Host;
use super::Pid;
use crate::errno::{Errno, SysResult};
use crate::vfs::Ino;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

// ---------------------------------------------------------------------------
// Pipes
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct Pipe {
    buf: RefCell<VecDeque<u8>>,
    writers: Cell<usize>,
    readers: Cell<usize>,
    wakers: RefCell<Vec<Waker>>,
}

impl Pipe {
    /// Create a pipe and return its two ends (like `std::sync::mpsc::channel`).
    #[allow(clippy::new_ret_no_self)]
    pub fn new() -> (PipeReader, PipeWriter) {
        let p = Rc::new(Pipe::default());
        (PipeReader::new(p.clone()), PipeWriter::new(p))
    }

    fn wake(&self) {
        for w in self.wakers.borrow_mut().drain(..) {
            w.wake();
        }
    }

    pub fn read(&self, max: usize) -> PipeRead<'_> {
        PipeRead { pipe: self, max }
    }

    pub fn available(&self) -> usize {
        self.buf.borrow().len()
    }
}

pub struct PipeReader(pub Rc<Pipe>);
pub struct PipeWriter(pub Rc<Pipe>);

impl PipeReader {
    fn new(p: Rc<Pipe>) -> Self {
        p.readers.set(p.readers.get() + 1);
        PipeReader(p)
    }
}
impl Drop for PipeReader {
    fn drop(&mut self) {
        self.0.readers.set(self.0.readers.get() - 1);
    }
}
impl PipeWriter {
    fn new(p: Rc<Pipe>) -> Self {
        p.writers.set(p.writers.get() + 1);
        PipeWriter(p)
    }
    pub fn write(&self, data: &[u8]) -> SysResult<usize> {
        if self.0.readers.get() == 0 {
            return Err(Errno::EPIPE);
        }
        self.0.buf.borrow_mut().extend(data.iter().copied());
        self.0.wake();
        Ok(data.len())
    }
}
impl Drop for PipeWriter {
    fn drop(&mut self) {
        self.0.writers.set(self.0.writers.get() - 1);
        if self.0.writers.get() == 0 {
            self.0.wake();
        }
    }
}

pub struct PipeRead<'a> {
    pipe: &'a Pipe,
    max: usize,
}

impl Future for PipeRead<'_> {
    type Output = Vec<u8>;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Vec<u8>> {
        let mut buf = self.pipe.buf.borrow_mut();
        if !buf.is_empty() {
            let n = buf.len().min(self.max);
            return Poll::Ready(buf.drain(..n).collect());
        }
        if self.pipe.writers.get() == 0 {
            return Poll::Ready(Vec::new());
        }
        self.pipe.wakers.borrow_mut().push(cx.waker().clone());
        Poll::Pending
    }
}

// ---------------------------------------------------------------------------
// TTY with a minimal line discipline
// ---------------------------------------------------------------------------

pub struct Tty {
    pub id: u32,
    pub sink: u32,
    host: Rc<dyn Host>,
    pub cols: Cell<u16>,
    pub rows: Cell<u16>,
    raw: Cell<bool>,
    line: RefCell<Vec<u8>>,
    input: RefCell<VecDeque<u8>>,
    eof: Cell<bool>,
    wakers: RefCell<Vec<Waker>>,
    pub fg_pgid: Cell<Pid>,
    /// Pending escape-sequence swallowing in cooked mode.
    esc: Cell<u8>,
    /// Whether the last output byte was a CR (for onlcr translation).
    last_cr: Cell<bool>,
}

/// What a byte of input asks the kernel to do.
pub enum TtyAction {
    Signal(&'static str),
}

impl Tty {
    pub fn new(id: u32, sink: u32, host: Rc<dyn Host>, cols: u16, rows: u16) -> Self {
        Tty {
            id,
            sink,
            host,
            cols: Cell::new(cols),
            rows: Cell::new(rows),
            raw: Cell::new(false),
            line: RefCell::new(Vec::new()),
            input: RefCell::new(VecDeque::new()),
            eof: Cell::new(false),
            wakers: RefCell::new(Vec::new()),
            fg_pgid: Cell::new(0),
            esc: Cell::new(0),
            last_cr: Cell::new(false),
        }
    }

    pub fn set_raw(&self, raw: bool) {
        if raw && !self.raw.get() {
            // Flush any partially typed cooked line into the raw queue.
            let pending: Vec<u8> = self.line.borrow_mut().drain(..).collect();
            self.input.borrow_mut().extend(pending);
        }
        self.raw.set(raw);
        self.wake();
    }

    pub fn is_raw(&self) -> bool {
        self.raw.get()
    }

    fn wake(&self) {
        for w in self.wakers.borrow_mut().drain(..) {
            w.wake();
        }
    }

    /// Write program output to the terminal, translating `\n` to `\r\n`.
    pub fn write(&self, data: &[u8]) {
        let mut out = Vec::with_capacity(data.len() + 16);
        let mut last_cr = self.last_cr.get();
        for &b in data {
            if b == b'\n' && !last_cr {
                out.push(b'\r');
            }
            out.push(b);
            last_cr = b == b'\r';
        }
        self.last_cr.set(last_cr);
        self.host.output(self.sink, &out);
    }

    fn echo(&self, data: &[u8]) {
        self.host.output(self.sink, data);
    }

    /// Feed keyboard input. Returns signals to deliver to the foreground process group.
    pub fn input(&self, data: &[u8]) -> Vec<TtyAction> {
        let mut actions = Vec::new();
        if self.raw.get() {
            self.input.borrow_mut().extend(data.iter().copied());
            self.wake();
            return actions;
        }
        for &b in data {
            // Swallow ANSI escape sequences (arrow keys etc.) in cooked mode.
            match self.esc.get() {
                1 => {
                    self.esc.set(if b == b'[' || b == b'O' { 2 } else { 0 });
                    continue;
                }
                2 => {
                    if (0x40..=0x7e).contains(&b) {
                        self.esc.set(0);
                    }
                    continue;
                }
                _ => {}
            }
            match b {
                0x1b => self.esc.set(1),
                0x03 => {
                    self.echo(b"^C\r\n");
                    self.line.borrow_mut().clear();
                    actions.push(TtyAction::Signal("SIGINT"));
                }
                0x1c => {
                    self.echo(b"^\\\r\n");
                    self.line.borrow_mut().clear();
                    actions.push(TtyAction::Signal("SIGQUIT"));
                }
                0x1a => {
                    self.echo(b"^Z\r\n");
                    actions.push(TtyAction::Signal("SIGTSTP"));
                }
                0x04 => {
                    let mut line = self.line.borrow_mut();
                    if line.is_empty() {
                        self.eof.set(true);
                    } else {
                        self.input.borrow_mut().extend(line.drain(..));
                    }
                    self.wake();
                }
                0x7f | 0x08 => {
                    let mut line = self.line.borrow_mut();
                    if !line.is_empty() {
                        // Remove a whole UTF-8 character.
                        while let Some(c) = line.pop() {
                            if c & 0xC0 != 0x80 {
                                break;
                            }
                        }
                        self.echo(b"\x08 \x08");
                    }
                }
                0x15 => {
                    let n = String::from_utf8_lossy(&self.line.borrow()).chars().count();
                    self.line.borrow_mut().clear();
                    for _ in 0..n {
                        self.echo(b"\x08 \x08");
                    }
                }
                b'\r' | b'\n' => {
                    self.echo(b"\r\n");
                    let mut line = self.line.borrow_mut();
                    line.push(b'\n');
                    self.input.borrow_mut().extend(line.drain(..));
                    self.wake();
                }
                _ => {
                    self.line.borrow_mut().push(b);
                    self.echo(&[b]);
                }
            }
        }
        actions
    }

    pub fn read(&self, max: usize) -> TtyRead<'_> {
        TtyRead { tty: self, max }
    }

    pub fn has_input(&self) -> bool {
        !self.input.borrow().is_empty()
    }
}

pub struct TtyRead<'a> {
    tty: &'a Tty,
    max: usize,
}

impl Future for TtyRead<'_> {
    type Output = Vec<u8>;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Vec<u8>> {
        let mut input = self.tty.input.borrow_mut();
        if !input.is_empty() {
            let n = input.len().min(self.max);
            return Poll::Ready(input.drain(..n).collect());
        }
        if self.tty.eof.get() {
            self.tty.eof.set(false);
            return Poll::Ready(Vec::new());
        }
        self.tty.wakers.borrow_mut().push(cx.waker().clone());
        Poll::Pending
    }
}

// ---------------------------------------------------------------------------
// Open file descriptions
// ---------------------------------------------------------------------------

pub struct FileHandle {
    pub path: String,
    pub ino: Ino,
    pub pos: Cell<u64>,
    pub append: bool,
    pub readable: bool,
    pub writable: bool,
}

pub enum OpenFile {
    PipeR(PipeReader),
    PipeW(PipeWriter),
    Tty(Rc<Tty>),
    File(FileHandle),
    /// Output forwarded to a host stream (API process output).
    Sink {
        host: Rc<dyn Host>,
        id: u32,
    },
    /// Writes are forwarded to a worker process as a message (used for child stdio pipes).
    Null,
}

impl OpenFile {
    pub fn tty(&self) -> Option<&Rc<Tty>> {
        match self {
            OpenFile::Tty(t) => Some(t),
            _ => None,
        }
    }

    pub fn is_tty(&self) -> bool {
        matches!(self, OpenFile::Tty(_))
    }

    pub fn kind(&self) -> &'static str {
        match self {
            OpenFile::PipeR(_) | OpenFile::PipeW(_) => "pipe",
            OpenFile::Tty(_) => "tty",
            OpenFile::File(_) => "file",
            OpenFile::Sink { .. } => "pipe",
            OpenFile::Null => "null",
        }
    }
}
