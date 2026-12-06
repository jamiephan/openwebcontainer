//! The boundary between the platform-independent kernel and its embedder
//! (the browser glue in `owc-wasm`, or a test harness natively).

use super::Pid;
use futures::future::LocalBoxFuture;
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct FetchResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

pub trait Host {
    /// Start a Web Worker running the Node.js runtime for `pid`. `init` is posted to it.
    fn spawn_worker(&self, pid: Pid, init: Value);
    /// Forcefully terminate the worker for `pid`.
    fn terminate_worker(&self, pid: Pid);
    /// Post an asynchronous message to thread `chan` of a worker process (0 = its main thread).
    fn post(&self, pid: Pid, chan: u32, msg: Value, bin: Option<Vec<u8>>);
    /// Deliver the response to a previously deferred synchronous syscall made on channel `chan`
    /// (0 = the process' main thread, otherwise a `worker_threads` thread of it).
    fn complete_syscall(&self, pid: Pid, chan: u32, resp: Vec<u8>);
    /// Bytes written to a host output sink (terminal or API process output stream).
    fn output(&self, sink: u32, data: &[u8]);
    /// Container-level events: `exit`, `port`, `server-ready`, `watch`, `xdg-open`, `error`...
    fn event(&self, name: &str, data: Value);
    /// Streaming HTTP responses for preview requests bridged into the virtual network.
    fn http_head(&self, req: u32, status: u16, headers: Vec<(String, String)>);
    fn http_chunk(&self, req: u32, data: &[u8]);
    fn http_end(&self, req: u32, error: Option<String>);
    /// Raw virtual-network sockets owned by the embedder (e.g. tunnelled preview WebSockets).
    fn sock_data(&self, sock: u32, data: &[u8]);
    fn sock_closed(&self, sock: u32);
    /// Outbound HTTP (used by the npm client).
    fn fetch(&self, req: FetchRequest) -> LocalBoxFuture<'static, Result<FetchResponse, String>>;
    fn sleep(&self, ms: f64) -> LocalBoxFuture<'static, ()>;
    fn spawn_local(&self, fut: LocalBoxFuture<'static, ()>);
    /// Milliseconds since the Unix epoch.
    fn now(&self) -> f64;
}
