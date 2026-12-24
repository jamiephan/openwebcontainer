//! Virtual TCP networking.
//!
//! Servers in worker processes `listen()` on virtual ports; clients (other workers, or the
//! kernel's HTTP bridge serving Service Worker preview requests) `connect()` to them. Every
//! connection is a pair of socket ids, one per endpoint; bytes written on one id are
//! delivered to its peer. Real HTTP/1.1 bytes flow over these sockets, so Node's `http`,
//! `net` and things like WebSocket upgrades all work the same way they do on a real OS.

use super::{Chan, Kernel, Pid};
use crate::errno::{Errno, SysResult};
use serde_json::json;
use std::collections::{HashMap, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    /// A worker process' thread (`Chan` 0 = main thread, otherwise a worker_threads thread).
    Worker(Pid, Chan),
    /// Like `Worker`, but buffered in `Net::natives` until the runtime asks (see `blocking.rs`).
    Blocking(Pid, Chan),
    /// Kernel-side HTTP client serving preview request `req`.
    Bridge(u32),
    /// Kernel-native client (e.g. `curl` builtin), buffered in `Net::natives`.
    Native(u32),
    /// Embedder-owned raw socket; bytes are forwarded to `Host::sock_data`.
    Raw,
}

#[derive(Default)]
pub struct NativeSock {
    pub(super) buf: Vec<u8>,
    pub(super) closed: bool,
    waker: Option<std::task::Waker>,
}

struct SockEnd {
    owner: Owner,
    peer: u32,
}

#[derive(Default)]
pub struct Net {
    /// TCP listeners: port -> listening (process, thread).
    pub listeners: HashMap<u16, (Pid, Chan)>,
    /// Unix domain socket listeners, keyed by absolute socket path.
    pub unix: HashMap<String, (Pid, Chan)>,
    socks: HashMap<u32, SockEnd>,
    bridges: HashMap<u32, Bridge>,
    pub(super) natives: HashMap<u32, NativeSock>,
    /// Connections (socket id, client port) waiting for a blocking `accept()`, per listening port.
    pub(super) accept_queues: HashMap<u16, VecDeque<(u32, u16)>>,
    pub(super) blocking_wakers: Vec<std::task::Waker>,
    next_sock: u32,
    next_ephemeral: u16,
}

impl Net {
    fn alloc_sock(&mut self) -> u32 {
        self.next_sock += 1;
        self.next_sock
    }
    fn ephemeral(&mut self) -> u16 {
        if self.next_ephemeral < 32768 {
            self.next_ephemeral = 32768;
        }
        loop {
            self.next_ephemeral = if self.next_ephemeral >= 60999 { 32768 } else { self.next_ephemeral + 1 };
            if !self.listeners.contains_key(&self.next_ephemeral) {
                return self.next_ephemeral;
            }
        }
    }
    /// Remove all listeners of `pid` (of its thread `chan` only, if given), returning the freed
    /// ports and unix socket paths.
    pub fn release(&mut self, pid: Pid, chan: Option<Chan>) -> (Vec<u16>, Vec<String>) {
        let mine = |o: &(Pid, Chan)| o.0 == pid && chan.is_none_or(|c| o.1 == c);
        let paths: Vec<String> = self.unix.iter().filter(|(_, o)| mine(o)).map(|(p, _)| p.clone()).collect();
        for p in &paths {
            self.unix.remove(p);
        }
        let ports: Vec<u16> = self.listeners.iter().filter(|(_, o)| mine(o)).map(|(port, _)| *port).collect();
        for p in &ports {
            self.accept_queues.remove(p);
            self.listeners.remove(p);
        }
        (ports, paths)
    }
}

// ---------------------------------------------------------------------------
// HTTP/1.1 response parser used by the bridge
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub enum HttpEvent {
    Head(u16, Vec<(String, String)>),
    Data(Vec<u8>),
    End,
}

#[derive(Debug)]
enum Body {
    Head,
    Length(usize),
    Chunked(Chunk),
    Close,
    None,
}

#[derive(Debug)]
enum Chunk {
    Size,
    Data(usize),
    DataEnd,
    Trailer,
}

#[derive(Debug)]
pub struct RespParser {
    buf: Vec<u8>,
    body: Body,
    head_request: bool,
    done: bool,
}

impl RespParser {
    pub fn new(head_request: bool) -> Self {
        RespParser { buf: Vec::new(), body: Body::Head, head_request, done: false }
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    pub fn feed(&mut self, data: &[u8]) -> Result<Vec<HttpEvent>, String> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        loop {
            if self.done {
                return Ok(out);
            }
            match &mut self.body {
                Body::Head => {
                    let mut headers = [httparse::EMPTY_HEADER; 128];
                    let mut resp = httparse::Response::new(&mut headers);
                    match resp.parse(&self.buf) {
                        Ok(httparse::Status::Complete(n)) => {
                            let status = resp.code.unwrap_or(200);
                            let hs: Vec<(String, String)> = resp
                                .headers
                                .iter()
                                .map(|h| (h.name.to_string(), String::from_utf8_lossy(h.value).to_string()))
                                .collect();
                            self.buf.drain(..n);
                            if (100..200).contains(&status) && status != 101 {
                                continue; // 100 Continue etc.
                            }
                            let get = |name: &str| {
                                hs.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone())
                            };
                            let chunked = get("transfer-encoding")
                                .map(|v| v.to_ascii_lowercase().contains("chunked"))
                                .unwrap_or(false);
                            let len = get("content-length").and_then(|v| v.trim().parse::<usize>().ok());
                            self.body = if self.head_request || status == 204 || status == 304 || status == 101 {
                                Body::None
                            } else if chunked {
                                Body::Chunked(Chunk::Size)
                            } else if let Some(l) = len {
                                Body::Length(l)
                            } else {
                                Body::Close
                            };
                            out.push(HttpEvent::Head(status, hs));
                        }
                        Ok(httparse::Status::Partial) => {
                            if self.buf.len() > 1 << 20 {
                                return Err("response head too large".into());
                            }
                            return Ok(out);
                        }
                        Err(e) => return Err(format!("invalid HTTP response: {}", e)),
                    }
                }
                Body::None => {
                    self.done = true;
                    out.push(HttpEvent::End);
                }
                Body::Length(rem) => {
                    if *rem == 0 {
                        self.done = true;
                        out.push(HttpEvent::End);
                        continue;
                    }
                    if self.buf.is_empty() {
                        return Ok(out);
                    }
                    let n = (*rem).min(self.buf.len());
                    *rem -= n;
                    out.push(HttpEvent::Data(self.buf.drain(..n).collect()));
                }
                Body::Close => {
                    if !self.buf.is_empty() {
                        out.push(HttpEvent::Data(std::mem::take(&mut self.buf)));
                    }
                    return Ok(out);
                }
                Body::Chunked(state) => match state {
                    Chunk::Size => {
                        let Some(pos) = find_crlf(&self.buf) else { return Ok(out) };
                        let line = String::from_utf8_lossy(&self.buf[..pos]).to_string();
                        self.buf.drain(..pos + 2);
                        let hex = line.split(';').next().unwrap_or("").trim();
                        let size = usize::from_str_radix(hex, 16).map_err(|_| format!("bad chunk size {:?}", hex))?;
                        *state = if size == 0 { Chunk::Trailer } else { Chunk::Data(size) };
                    }
                    Chunk::Data(rem) => {
                        if self.buf.is_empty() {
                            return Ok(out);
                        }
                        let n = (*rem).min(self.buf.len());
                        *rem -= n;
                        out.push(HttpEvent::Data(self.buf.drain(..n).collect()));
                        if *rem == 0 {
                            *state = Chunk::DataEnd;
                        }
                    }
                    Chunk::DataEnd => {
                        if self.buf.len() < 2 {
                            return Ok(out);
                        }
                        self.buf.drain(..2);
                        *state = Chunk::Size;
                    }
                    Chunk::Trailer => {
                        let Some(pos) = find_crlf(&self.buf) else { return Ok(out) };
                        self.buf.drain(..pos + 2);
                        if pos == 0 {
                            self.done = true;
                            out.push(HttpEvent::End);
                        }
                    }
                },
            }
        }
    }

    /// The connection was closed by the server.
    pub fn eof(&mut self) -> Result<Vec<HttpEvent>, String> {
        if self.done {
            return Ok(vec![]);
        }
        match self.body {
            Body::Close => {
                self.done = true;
                let mut out = Vec::new();
                if !self.buf.is_empty() {
                    out.push(HttpEvent::Data(std::mem::take(&mut self.buf)));
                }
                out.push(HttpEvent::End);
                Ok(out)
            }
            Body::Head => Err("socket hang up".into()),
            _ => Err("connection closed before response completed".into()),
        }
    }
}

fn find_crlf(b: &[u8]) -> Option<usize> {
    b.windows(2).position(|w| w == b"\r\n")
}

struct Bridge {
    req: u32,
    parser: RespParser,
}

pub fn serialize_request(method: &str, path: &str, port: u16, headers: &[(String, String)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("{} {} HTTP/1.1\r\n", method, if path.is_empty() { "/" } else { path });
    let mut has_host = false;
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if matches!(lk.as_str(), "content-length" | "connection" | "transfer-encoding" | "keep-alive") {
            continue;
        }
        if lk == "host" {
            has_host = true;
        }
        out.push_str(&format!("{}: {}\r\n", k, v.replace(['\r', '\n'], " ")));
    }
    if !has_host {
        out.push_str(&format!("Host: localhost:{}\r\n", port));
    }
    if !body.is_empty() || matches!(method, "POST" | "PUT" | "PATCH") {
        out.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    out.push_str("Connection: close\r\n\r\n");
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

// ---------------------------------------------------------------------------
// Kernel networking API
// ---------------------------------------------------------------------------

impl Kernel {
    pub fn net_listen(&self, pid: Pid, port: u16) -> SysResult<u16> {
        let port = {
            let mut net = self.0.net.borrow_mut();
            let port = if port == 0 { net.ephemeral() } else { port };
            if net.listeners.contains_key(&port) {
                return Err(Errno::EADDRINUSE);
            }
            net.listeners.insert(port, (pid, self.0.cur_chan.get()));
            port
        };
        self.0.host.event("port", json!({ "port": port, "type": "open", "pid": pid }));
        Ok(port)
    }

    pub fn net_unlisten(&self, pid: Pid, port: u16) {
        let removed = {
            let mut net = self.0.net.borrow_mut();
            if net.listeners.get(&port).is_some_and(|o| o.0 == pid) {
                net.listeners.remove(&port);
                let queued = net.accept_queues.remove(&port).unwrap_or_default();
                drop(net);
                for (sock, _) in queued {
                    self.blocking_close(sock);
                }
                true
            } else {
                false
            }
        };
        if removed {
            self.0.host.event("port", json!({ "port": port, "type": "close" }));
        }
    }

    pub fn net_is_listening(&self, port: u16) -> bool {
        self.0.net.borrow().listeners.contains_key(&port)
    }

    /// Connect to a virtual port. Returns the connecting side's socket id.
    pub fn net_connect(&self, owner: Owner, port: u16) -> SysResult<u32> {
        let listener = *self.0.net.borrow().listeners.get(&port).ok_or(Errno::ECONNREFUSED)?;
        let queued = self.0.net.borrow().accept_queues.contains_key(&port);
        if queued {
            return Ok(self.net_pair_queued(owner, listener, port));
        }
        Ok(self.net_pair(owner, listener, json!({ "port": port })))
    }

    /// Create a connected socket pair and queue the accepting side for a blocking `accept()`.
    fn net_pair_queued(&self, owner: Owner, listener: (Pid, Chan), port: u16) -> u32 {
        let a = {
            let mut net = self.0.net.borrow_mut();
            let a = net.alloc_sock();
            let b = net.alloc_sock();
            net.socks.insert(a, SockEnd { owner, peer: b });
            net.socks.insert(b, SockEnd { owner: Owner::Blocking(listener.0, listener.1), peer: a });
            net.natives.insert(b, NativeSock::default());
            let client_port = net.ephemeral();
            net.accept_queues.entry(port).or_default().push_back((b, client_port));
            a
        };
        self.wake_blocking();
        a
    }

    pub(super) fn net_is_open(&self, sock: u32) -> bool {
        self.0.net.borrow().socks.contains_key(&sock)
    }

    /// Create a connected socket pair and announce the accepting side to `listener`.
    fn net_pair(&self, owner: Owner, listener: (Pid, Chan), mut conn: serde_json::Value) -> u32 {
        let (a, b, remote_port) = {
            let mut net = self.0.net.borrow_mut();
            let a = net.alloc_sock();
            let b = net.alloc_sock();
            net.socks.insert(a, SockEnd { owner, peer: b });
            net.socks.insert(b, SockEnd { owner: Owner::Worker(listener.0, listener.1), peer: a });
            let rp = net.ephemeral();
            (a, b, rp)
        };
        if let Some(o) = conn.as_object_mut() {
            o.insert("t".into(), json!("conn"));
            o.insert("id".into(), json!(b));
            o.insert("remotePort".into(), json!(remote_port));
            o.insert("peer".into(), json!(a));
        }
        self.0.host.post(listener.0, listener.1, conn, None);
        a
    }

    // ---- Unix domain sockets (named by filesystem path; the socket file is a placeholder entry)

    pub fn net_listen_unix(&self, pid: Pid, path: &str) -> SysResult<()> {
        if self.0.net.borrow().unix.contains_key(path) {
            return Err(Errno::EADDRINUSE);
        }
        let created = self.with_vfs(|v| {
            if v.exists(path) {
                return Err(Errno::EADDRINUSE); // like bind(2): a stale socket file must be unlinked first
            }
            v.write_file(
                path,
                &[],
                crate::vfs::WriteOpts { create: true, truncate: true, append: false, exclusive: true },
            )
        });
        created?;
        self.0.net.borrow_mut().unix.insert(path.to_string(), (pid, self.0.cur_chan.get()));
        Ok(())
    }

    pub fn net_unlisten_unix(&self, pid: Pid, path: &str) {
        let removed = {
            let mut net = self.0.net.borrow_mut();
            if net.unix.get(path).is_some_and(|o| o.0 == pid) {
                net.unix.remove(path);
                true
            } else {
                false
            }
        };
        if removed {
            // libuv unlinks the socket file when the server closes
            let _ = self.with_vfs(|v| v.unlink(path));
        }
    }

    pub fn net_connect_unix(&self, owner: Owner, path: &str) -> SysResult<u32> {
        let listener = self.0.net.borrow().unix.get(path).copied();
        match listener {
            Some(l) => Ok(self.net_pair(owner, l, json!({ "path": path }))),
            None if self.vfs().exists(path) => Err(Errno::ECONNREFUSED),
            None => Err(Errno::ENOENT),
        }
    }

    fn deliver(&self, to: u32, what: Delivery) {
        let owner = match self.0.net.borrow().socks.get(&to) {
            Some(s) => s.owner,
            None => return,
        };
        match owner {
            Owner::Worker(pid, chan) => match what {
                Delivery::Data(d) => self.0.host.post(pid, chan, json!({ "t": "sockData", "id": to }), Some(d)),
                Delivery::End => self.0.host.post(pid, chan, json!({ "t": "sockEnd", "id": to }), None),
                Delivery::Close => self.0.host.post(pid, chan, json!({ "t": "sockClose", "id": to }), None),
            },
            Owner::Bridge(_) => self.bridge_input(to, what),
            Owner::Raw => match what {
                Delivery::Data(d) => self.0.host.sock_data(to, &d),
                Delivery::End | Delivery::Close => self.0.host.sock_closed(to),
            },
            Owner::Blocking(..) => {
                if let Some(ns) = self.0.net.borrow_mut().natives.get_mut(&to) {
                    match what {
                        Delivery::Data(d) => ns.buf.extend(d),
                        Delivery::End | Delivery::Close => ns.closed = true,
                    }
                }
                self.wake_blocking();
            }
            Owner::Native(_) => {
                let mut net = self.0.net.borrow_mut();
                if let Some(ns) = net.natives.get_mut(&to) {
                    match what {
                        Delivery::Data(d) => ns.buf.extend(d),
                        Delivery::End | Delivery::Close => ns.closed = true,
                    }
                    if let Some(w) = ns.waker.take() {
                        w.wake();
                    }
                }
            }
        }
    }

    fn peer_of(&self, sock: u32) -> Option<u32> {
        self.0.net.borrow().socks.get(&sock).map(|s| s.peer)
    }

    pub fn net_send(&self, sock: u32, data: Vec<u8>) {
        if let Some(peer) = self.peer_of(sock) {
            self.deliver(peer, Delivery::Data(data));
        }
    }

    pub fn net_end(&self, sock: u32) {
        if let Some(peer) = self.peer_of(sock) {
            self.deliver(peer, Delivery::End);
        }
    }

    pub fn net_close(&self, sock: u32) {
        let peer = {
            let mut net = self.0.net.borrow_mut();
            let Some(s) = net.socks.remove(&sock) else { return };
            Some(s.peer)
        };
        if let Some(peer) = peer {
            self.deliver(peer, Delivery::Close);
            let mut net = self.0.net.borrow_mut();
            net.socks.remove(&peer);
            net.bridges.remove(&peer);
        }
    }

    /// Close the sockets of `pid` (of its thread `chan` only, if given).
    pub(crate) fn net_close_all(&self, pid: Pid, chan: Option<Chan>) {
        let ids: Vec<u32> = self
            .0
            .net
            .borrow()
            .socks
            .iter()
            .filter(|(_, s)| matches!(s.owner, Owner::Worker(p, c) | Owner::Blocking(p, c) if p == pid && chan.is_none_or(|x| x == c)))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            self.blocking_close(id);
        }
    }

    /// Open an embedder-owned raw connection to a virtual port (returns its socket id).
    pub fn raw_connect(&self, port: u16) -> SysResult<u32> {
        self.net_connect(Owner::Raw, port)
    }

    /// Bridge an HTTP request (from the Service Worker preview) into the virtual network.
    /// The response is streamed back via `Host::http_head/http_chunk/http_end`.
    pub fn http_request(
        &self,
        req: u32,
        port: u16,
        method: &str,
        path: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) {
        let sock = match self.net_connect(Owner::Bridge(req), port) {
            Ok(s) => s,
            Err(e) => {
                self.0.host.http_end(req, Some(format!("{}: port {} is not open", e.code(), port)));
                return;
            }
        };
        self.0
            .net
            .borrow_mut()
            .bridges
            .insert(sock, Bridge { req, parser: RespParser::new(method.eq_ignore_ascii_case("HEAD")) });
        let bytes = serialize_request(method, path, port, &headers, &body);
        self.net_send(sock, bytes);
    }

    /// Abort a bridged request (e.g. the preview navigated away).
    pub fn http_abort(&self, req: u32) {
        let sock = self.0.net.borrow().bridges.iter().find(|(_, b)| b.req == req).map(|(s, _)| *s);
        if let Some(s) = sock {
            self.net_close(s);
        }
    }

    fn bridge_input(&self, sock: u32, what: Delivery) {
        let (req, result) = {
            let mut net = self.0.net.borrow_mut();
            let Some(b) = net.bridges.get_mut(&sock) else { return };
            let r = match what {
                Delivery::Data(d) => b.parser.feed(&d),
                Delivery::End | Delivery::Close => b.parser.eof(),
            };
            (b.req, r)
        };
        let mut finished = false;
        match result {
            Ok(events) => {
                for ev in events {
                    match ev {
                        HttpEvent::Head(status, headers) => self.0.host.http_head(req, status, headers),
                        HttpEvent::Data(d) => self.0.host.http_chunk(req, &d),
                        HttpEvent::End => {
                            self.0.host.http_end(req, None);
                            finished = true;
                        }
                    }
                }
            }
            Err(e) => {
                self.0.host.http_end(req, Some(e));
                finished = true;
            }
        }
        if finished {
            self.0.net.borrow_mut().bridges.remove(&sock);
            self.net_close(sock);
        }
    }
}

enum Delivery {
    Data(Vec<u8>),
    End,
    Close,
}

struct NativeRecv<'a> {
    k: &'a Kernel,
    sock: u32,
}

impl std::future::Future for NativeRecv<'_> {
    type Output = (Vec<u8>, bool);
    fn poll(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        let mut net = self.k.0.net.borrow_mut();
        let Some(ns) = net.natives.get_mut(&self.sock) else { return std::task::Poll::Ready((Vec::new(), true)) };
        if !ns.buf.is_empty() || ns.closed {
            return std::task::Poll::Ready((std::mem::take(&mut ns.buf), ns.closed));
        }
        ns.waker = Some(cx.waker().clone());
        std::task::Poll::Pending
    }
}

impl Kernel {
    /// Perform an HTTP request against a virtual port from inside the kernel.
    pub async fn native_http(
        &self,
        port: u16,
        method: &str,
        path: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
        let id = self.next_id();
        let sock = self
            .net_connect(Owner::Native(id), port)
            .map_err(|e| format!("Failed to connect to localhost port {}: {}", port, e.description()))?;
        self.0.net.borrow_mut().natives.insert(sock, NativeSock::default());
        self.net_send(sock, serialize_request(method, path, port, &headers, &body));
        let mut parser = RespParser::new(method.eq_ignore_ascii_case("HEAD"));
        let mut status = 0;
        let mut hs = Vec::new();
        let mut out = Vec::new();
        let result = loop {
            let (data, closed) = NativeRecv { k: self, sock }.await;
            let evs = if !data.is_empty() { parser.feed(&data) } else { Ok(vec![]) };
            let evs = match evs {
                Ok(mut e) => {
                    if closed && !parser.is_done() {
                        match parser.eof() {
                            Ok(more) => e.extend(more),
                            Err(er) => break Err(er),
                        }
                    }
                    e
                }
                Err(e) => break Err(e),
            };
            let mut done = false;
            for ev in evs {
                match ev {
                    HttpEvent::Head(s, h) => {
                        status = s;
                        hs = h;
                    }
                    HttpEvent::Data(d) => out.extend(d),
                    HttpEvent::End => done = true,
                }
            }
            if done {
                break Ok((status, hs, out));
            }
            if closed {
                break Err("connection closed".into());
            }
        };
        self.0.net.borrow_mut().natives.remove(&sock);
        self.net_close(sock);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_content_length() {
        let mut p = RespParser::new(false);
        let ev = p.feed(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-A: b\r\n\r\nhel").unwrap();
        assert_eq!(
            ev[0],
            HttpEvent::Head(200, vec![("Content-Length".into(), "5".into()), ("X-A".into(), "b".into())])
        );
        assert_eq!(ev[1], HttpEvent::Data(b"hel".to_vec()));
        let ev = p.feed(b"lo").unwrap();
        assert_eq!(ev, vec![HttpEvent::Data(b"lo".to_vec()), HttpEvent::End]);
    }

    #[test]
    fn parse_chunked_split() {
        let mut p = RespParser::new(false);
        let raw = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n";
        let mut all = Vec::new();
        for b in raw.iter() {
            all.extend(p.feed(&[*b]).unwrap());
        }
        let body: Vec<u8> = all
            .iter()
            .filter_map(|e| if let HttpEvent::Data(d) = e { Some(d.clone()) } else { None })
            .flatten()
            .collect();
        assert_eq!(body, b"hello world");
        assert!(matches!(all[0], HttpEvent::Head(201, _)));
        assert_eq!(all.last(), Some(&HttpEvent::End));
    }

    #[test]
    fn parse_close_delimited() {
        let mut p = RespParser::new(false);
        let ev = p.feed(b"HTTP/1.0 200 OK\r\n\r\nabc").unwrap();
        assert_eq!(ev.len(), 2);
        assert_eq!(p.eof().unwrap(), vec![HttpEvent::End]);
    }
}
