//! WebAssembly bindings for OpenWebContainer.
//!
//! * [`OwcKernel`] — the container kernel, driven by the JS host on the main thread.
//! * [`Hasher`], [`Hmac`], [`ZStream`], [`pbkdf2`] — synchronous crypto/zlib primitives used
//!   by the Node.js runtime inside worker processes (Node's `crypto.createHash` and
//!   `zlib.*Sync` are synchronous, which WebCrypto/CompressionStream cannot provide).

use futures::future::LocalBoxFuture;
use js_sys::{Function, Promise, Reflect, Uint8Array};
use owc_core::errno::Errno;
use owc_core::kernel::host::{FetchRequest, FetchResponse, Host};
use owc_core::kernel::{Kernel, Pid};
use owc_core::path;
use serde_json::{json, Value};
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen]
pub fn version() -> String {
    owc_core::version().to_string()
}

fn get_fn(obj: &JsValue, name: &str) -> Function {
    Reflect::get(obj, &JsValue::from_str(name))
        .ok()
        .and_then(|f| f.dyn_into::<Function>().ok())
        .unwrap_or_else(|| Function::new_no_args(""))
}

fn bytes(data: &[u8]) -> JsValue {
    Uint8Array::from(data).into()
}

struct JsHost {
    this: JsValue,
    spawn_worker: Function,
    terminate_worker: Function,
    post: Function,
    complete_syscall: Function,
    output: Function,
    event: Function,
    http_head: Function,
    http_chunk: Function,
    http_end: Function,
    sock_data: Function,
    sock_closed: Function,
    fetch: Function,
    sleep: Function,
}

impl JsHost {
    fn new(obj: JsValue) -> Self {
        JsHost {
            spawn_worker: get_fn(&obj, "spawnWorker"),
            terminate_worker: get_fn(&obj, "terminateWorker"),
            post: get_fn(&obj, "post"),
            complete_syscall: get_fn(&obj, "completeSyscall"),
            output: get_fn(&obj, "output"),
            event: get_fn(&obj, "event"),
            http_head: get_fn(&obj, "httpHead"),
            http_chunk: get_fn(&obj, "httpChunk"),
            http_end: get_fn(&obj, "httpEnd"),
            sock_data: get_fn(&obj, "sockData"),
            sock_closed: get_fn(&obj, "sockClosed"),
            fetch: get_fn(&obj, "fetch"),
            sleep: get_fn(&obj, "sleep"),
            this: obj,
        }
    }
    fn call(&self, f: &Function, args: &[JsValue]) -> JsValue {
        let arr = js_sys::Array::new();
        for a in args {
            arr.push(a);
        }
        match f.apply(&self.this, &arr) {
            Ok(v) => v,
            Err(e) => {
                web_log(&format!("owc host callback threw: {:?}", e));
                JsValue::UNDEFINED
            }
        }
    }
}

fn web_log(s: &str) {
    let console = Reflect::get(&js_sys::global(), &"console".into()).unwrap_or(JsValue::UNDEFINED);
    let error = get_fn(&console, "error");
    let _ = error.call1(&console, &JsValue::from_str(s));
}

impl Host for JsHost {
    fn spawn_worker(&self, pid: Pid, init: Value) {
        self.call(&self.spawn_worker, &[pid.into(), JsValue::from_str(&init.to_string())]);
    }
    fn terminate_worker(&self, pid: Pid) {
        self.call(&self.terminate_worker, &[pid.into()]);
    }
    fn post(&self, pid: Pid, chan: u32, msg: Value, bin: Option<Vec<u8>>) {
        let b = bin.map(|b| bytes(&b)).unwrap_or(JsValue::UNDEFINED);
        self.call(&self.post, &[pid.into(), chan.into(), JsValue::from_str(&msg.to_string()), b]);
    }
    fn complete_syscall(&self, pid: Pid, chan: u32, resp: Vec<u8>) {
        self.call(&self.complete_syscall, &[pid.into(), chan.into(), bytes(&resp)]);
    }
    fn output(&self, sink: u32, data: &[u8]) {
        self.call(&self.output, &[sink.into(), bytes(data)]);
    }
    fn event(&self, name: &str, data: Value) {
        self.call(&self.event, &[JsValue::from_str(name), JsValue::from_str(&data.to_string())]);
    }
    fn http_head(&self, req: u32, status: u16, headers: Vec<(String, String)>) {
        let h = serde_json::to_string(&headers).unwrap_or_default();
        self.call(&self.http_head, &[req.into(), status.into(), JsValue::from_str(&h)]);
    }
    fn http_chunk(&self, req: u32, data: &[u8]) {
        self.call(&self.http_chunk, &[req.into(), bytes(data)]);
    }
    fn http_end(&self, req: u32, error: Option<String>) {
        let e = error.map(|e| JsValue::from_str(&e)).unwrap_or(JsValue::NULL);
        self.call(&self.http_end, &[req.into(), e]);
    }
    fn sock_data(&self, sock: u32, data: &[u8]) {
        self.call(&self.sock_data, &[sock.into(), bytes(data)]);
    }
    fn sock_closed(&self, sock: u32) {
        self.call(&self.sock_closed, &[sock.into()]);
    }
    fn fetch(&self, req: FetchRequest) -> LocalBoxFuture<'static, Result<FetchResponse, String>> {
        let headers = serde_json::to_string(&req.headers).unwrap_or_default();
        let body = req.body.map(|b| bytes(&b)).unwrap_or(JsValue::UNDEFINED);
        let p = self.call(
            &self.fetch,
            &[JsValue::from_str(&req.url), JsValue::from_str(&req.method), JsValue::from_str(&headers), body],
        );
        Box::pin(async move {
            let p: Promise = p.dyn_into().map_err(|_| "fetch did not return a promise".to_string())?;
            let r = JsFuture::from(p).await.map_err(|e| e.as_string().unwrap_or_else(|| format!("{:?}", e)))?;
            let status = Reflect::get(&r, &"status".into()).ok().and_then(|v| v.as_f64()).unwrap_or(0.0) as u16;
            let headers: Vec<(String, String)> = Reflect::get(&r, &"headers".into())
                .ok()
                .and_then(|v| v.as_string())
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
            let body = Reflect::get(&r, &"body".into()).ok().map(|b| Uint8Array::new(&b).to_vec()).unwrap_or_default();
            Ok(FetchResponse { status, headers, body })
        })
    }
    fn sleep(&self, ms: f64) -> LocalBoxFuture<'static, ()> {
        let p = self.call(&self.sleep, &[ms.into()]);
        Box::pin(async move {
            if let Ok(p) = p.dyn_into::<Promise>() {
                let _ = JsFuture::from(p).await;
            }
        })
    }
    fn spawn_local(&self, fut: LocalBoxFuture<'static, ()>) {
        wasm_bindgen_futures::spawn_local(fut);
    }
    fn now(&self) -> f64 {
        js_sys::Date::now()
    }
}

fn errno_err(e: Errno, syscall: &str, p: &str) -> JsValue {
    let err = js_sys::Error::new(&format!("{}: {}, {} '{}'", e.code(), e.description(), syscall, p));
    let _ = Reflect::set(&err, &"code".into(), &e.code().into());
    let _ = Reflect::set(&err, &"errno".into(), &e.errno().into());
    let _ = Reflect::set(&err, &"syscall".into(), &syscall.into());
    let _ = Reflect::set(&err, &"path".into(), &p.into());
    err.into()
}

fn str_err(msg: &str) -> JsValue {
    js_sys::Error::new(msg).into()
}

#[wasm_bindgen]
pub struct OwcKernel {
    k: Kernel,
}

#[wasm_bindgen]
impl OwcKernel {
    #[wasm_bindgen(constructor)]
    pub fn new(host: JsValue, workdir_name: String) -> OwcKernel {
        let host: Rc<dyn Host> = Rc::new(JsHost::new(host));
        OwcKernel { k: Kernel::new(host, &workdir_name) }
    }

    pub fn workdir(&self) -> String {
        self.k.workdir()
    }

    #[wasm_bindgen(js_name = setRegistry)]
    pub fn set_registry(&self, registry: String, tarball_from: Option<String>, tarball_to: Option<String>) {
        let mut cfg = self.k.0.config.borrow_mut();
        cfg.registry = registry;
        cfg.tarball_rewrite = match (tarball_from, tarball_to) {
            (Some(f), Some(t)) => Some((f, t)),
            _ => None,
        };
    }

    #[wasm_bindgen(js_name = setEnv)]
    pub fn set_env(&self, key: String, value: String) {
        self.k.0.config.borrow_mut().env.insert(key, value);
    }

    /// Spawn a process for the embedder. `opts` is JSON: `{cwd, env, terminal: {cols, rows}}`.
    pub fn spawn(&self, command: String, args_json: String, opts_json: String, sink: u32) -> Result<u32, JsValue> {
        let args: Vec<String> = serde_json::from_str(&args_json).map_err(|e| str_err(&e.to_string()))?;
        let opts: Value = serde_json::from_str(&opts_json).unwrap_or(Value::Null);
        let cwd = opts.get("cwd").and_then(|c| c.as_str()).map(String::from);
        let env = opts.get("env").and_then(|e| e.as_object()).map(|o| {
            o.iter().map(|(k, v)| (k.clone(), v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))).collect()
        });
        let terminal = opts.get("terminal").filter(|t| !t.is_null()).map(|t| {
            (
                t.get("cols").and_then(|c| c.as_u64()).unwrap_or(80) as u16,
                t.get("rows").and_then(|c| c.as_u64()).unwrap_or(24) as u16,
            )
        });
        self.k.api_spawn(&command, args, cwd, env, terminal, sink).map_err(|e| errno_err(e, "spawn", &command))
    }

    pub fn input(&self, pid: u32, data: &[u8]) {
        self.k.api_input(pid, data);
    }

    #[wasm_bindgen(js_name = closeInput)]
    pub fn close_input(&self, pid: u32) {
        self.k.api_close_input(pid);
    }

    pub fn resize(&self, pid: u32, cols: u16, rows: u16) {
        self.k.api_resize(pid, cols, rows);
    }

    /// `WebContainerProcess.kill()`: signals the process and its process group.
    pub fn kill(&self, pid: u32, signal: String) -> bool {
        self.k.signal_tree(pid, &signal).is_ok()
    }

    /// Synchronous syscall from a worker (`chan` 0 = main thread, otherwise a worker_threads
    /// thread id). Returns the response, or undefined if deferred.
    pub fn syscall(&self, pid: u32, chan: u32, req: &[u8]) -> Option<Vec<u8>> {
        self.k.syscall_on(pid, chan, req)
    }

    /// Asynchronous message from thread `chan` of a worker (0 = main thread).
    pub fn message(&self, pid: u32, chan: u32, req: &[u8]) {
        self.k.message_on(pid, chan, req);
    }

    /// A worker_threads thread of `pid` ended: drop the servers, sockets and watchers it owned.
    #[wasm_bindgen(js_name = threadExited)]
    pub fn thread_exited(&self, pid: u32, chan: u32) {
        self.k.thread_exited(pid, chan);
    }

    /// The worker for `pid` died unexpectedly (error event / crash).
    #[wasm_bindgen(js_name = workerDied)]
    pub fn worker_died(&self, pid: u32, code: i32) {
        self.k.exit(pid, code, None);
    }

    #[wasm_bindgen(js_name = isAlive)]
    pub fn is_alive(&self, pid: u32) -> bool {
        self.k.is_alive(pid)
    }

    /// Serve a module for the Service Worker. Returns `{status, contentType, body}`.
    #[wasm_bindgen(js_name = serveModule)]
    pub fn serve_module(&self, base: String, kind: String, rest: String, query: String) -> JsValue {
        let r = self.k.serve_module(&base, &kind, &rest, &query);
        let obj = js_sys::Object::new();
        let _ = Reflect::set(&obj, &"status".into(), &r.status.into());
        let _ = Reflect::set(&obj, &"contentType".into(), &r.content_type.into());
        let _ = Reflect::set(&obj, &"body".into(), &bytes(&r.body));
        obj.into()
    }

    /// Serve an `fs` module from embedder-supplied source (type-stripped TypeScript).
    #[wasm_bindgen(js_name = serveModuleSource)]
    pub fn serve_module_source(&self, base: String, rest: String, query: String, source: String) -> JsValue {
        let r = self.k.serve_module_source(&base, &rest, &query, &source);
        let obj = js_sys::Object::new();
        let _ = Reflect::set(&obj, &"status".into(), &r.status.into());
        let _ = Reflect::set(&obj, &"contentType".into(), &r.content_type.into());
        let _ = Reflect::set(&obj, &"body".into(), &bytes(&r.body));
        obj.into()
    }

    #[wasm_bindgen(js_name = httpRequest)]
    pub fn http_request(&self, req: u32, port: u16, method: String, path: String, headers_json: String, body: &[u8]) {
        let headers: Vec<(String, String)> = serde_json::from_str(&headers_json).unwrap_or_default();
        self.k.http_request(req, port, &method, &path, headers, body.to_vec());
    }

    #[wasm_bindgen(js_name = httpAbort)]
    pub fn http_abort(&self, req: u32) {
        self.k.http_abort(req);
    }

    /// Open a raw socket to a virtual port (embedder side). Data arrives via host.sockData.
    #[wasm_bindgen(js_name = rawConnect)]
    pub fn raw_connect(&self, port: u16) -> Result<u32, JsValue> {
        self.k.raw_connect(port).map_err(|e| errno_err(e, "connect", &port.to_string()))
    }

    #[wasm_bindgen(js_name = rawSend)]
    pub fn raw_send(&self, sock: u32, data: &[u8]) {
        self.k.net_send(sock, data.to_vec());
    }

    #[wasm_bindgen(js_name = rawClose)]
    pub fn raw_close(&self, sock: u32) {
        self.k.net_close(sock);
    }

    #[wasm_bindgen(js_name = isListening)]
    pub fn is_listening(&self, port: u16) -> bool {
        self.k.net_is_listening(port)
    }

    pub fn processes(&self) -> String {
        serde_json::to_string(&self.k.list_processes()).unwrap_or_default()
    }

    // ------------------------------------------------------------------ fs API

    fn abs(&self, p: &str) -> String {
        path::resolve(&self.k.workdir(), p)
    }

    #[wasm_bindgen(js_name = readFile)]
    pub fn read_file(&self, p: String) -> Result<Vec<u8>, JsValue> {
        let a = self.abs(&p);
        self.k.vfs().read_file(&a).map(|d| d.to_vec()).map_err(|e| errno_err(e, "open", &p))
    }

    #[wasm_bindgen(js_name = writeFile)]
    pub fn write_file(&self, p: String, data: &[u8], append: bool) -> Result<(), JsValue> {
        self.k.api_write_file(&p, data, append).map_err(|e| errno_err(e, "open", &p))
    }

    pub fn readdir(&self, p: String) -> Result<String, JsValue> {
        let a = self.abs(&p);
        let entries = self.k.vfs().readdir(&a).map_err(|e| errno_err(e, "scandir", &p))?;
        Ok(json!(entries.into_iter().map(|(n, t)| json!([n, t.as_u8()])).collect::<Vec<_>>()).to_string())
    }

    pub fn mkdir(&self, p: String, recursive: bool) -> Result<Option<String>, JsValue> {
        let a = self.abs(&p);
        self.k.with_vfs(|v| v.mkdir(&a, recursive)).map_err(|e| errno_err(e, "mkdir", &p))
    }

    pub fn rm(&self, p: String, recursive: bool, force: bool) -> Result<(), JsValue> {
        let a = self.abs(&p);
        let is_dir = self.k.vfs().lstat(&a).map(|s| s.file_type == owc_core::vfs::FileType::Dir).unwrap_or(false);
        if is_dir && !recursive {
            return self.k.with_vfs(|v| v.rmdir(&a)).map_err(|e| errno_err(e, "rmdir", &p));
        }
        self.k.with_vfs(|v| v.rm(&a, recursive, force)).map_err(|e| errno_err(e, "rm", &p))
    }

    pub fn rename(&self, from: String, to: String) -> Result<(), JsValue> {
        let (a, b) = (self.abs(&from), self.abs(&to));
        self.k.with_vfs(|v| v.rename(&a, &b)).map_err(|e| errno_err(e, "rename", &from))
    }

    pub fn stat(&self, p: String) -> Result<String, JsValue> {
        let a = self.abs(&p);
        let st = self.k.vfs().stat(&a).map_err(|e| errno_err(e, "stat", &p))?;
        Ok(serde_json::to_string(&st).unwrap_or_default())
    }

    pub fn exists(&self, p: String) -> bool {
        self.k.vfs().exists(&self.abs(&p))
    }

    pub fn watch(&self, p: String, recursive: bool) -> Result<u32, JsValue> {
        let a = self.abs(&p);
        self.k.add_watcher(None, &a, recursive).map_err(|e| errno_err(e, "watch", &p))
    }

    pub fn unwatch(&self, id: u32) {
        self.k.remove_watcher(id);
    }

    /// Mount a FileSystemTree (JSON with `{"$bytes": base64}` for binary contents).
    pub fn chmod(&self, p: String, mode: u32) -> Result<(), JsValue> {
        let a = self.abs(&p);
        self.k.with_vfs(|v| v.chmod(&a, mode)).map_err(|e| errno_err(e, "chmod", &p))
    }

    #[wasm_bindgen(js_name = mountTree)]
    pub fn mount_tree(&self, tree_json: String, mount_point: Option<String>) -> Result<u32, JsValue> {
        let tree: Value = serde_json::from_str(&tree_json).map_err(|e| str_err(&e.to_string()))?;
        let base = self.abs(mount_point.as_deref().unwrap_or("."));
        self.k.with_vfs(|v| v.mount_tree(&base, &tree)).map(|n| n as u32).map_err(|e| errno_err(e, "mount", &base))
    }

    #[wasm_bindgen(js_name = mountSnapshot)]
    pub fn mount_snapshot(&self, data: &[u8], mount_point: Option<String>) -> Result<u32, JsValue> {
        let base = self.abs(mount_point.as_deref().unwrap_or("."));
        self.k.with_vfs(|v| v.restore_snapshot(&base, data)).map(|n| n as u32).map_err(|e| errno_err(e, "mount", &base))
    }

    #[wasm_bindgen(js_name = exportTree)]
    pub fn export_tree(&self, p: String, excludes_json: String) -> Result<String, JsValue> {
        let excludes: Vec<String> = serde_json::from_str(&excludes_json).unwrap_or_default();
        let a = self.abs(&p);
        self.k.vfs().export_tree(&a, &excludes).map(|v| v.to_string()).map_err(|e| errno_err(e, "export", &p))
    }

    #[wasm_bindgen(js_name = exportSnapshot)]
    pub fn export_snapshot(&self, p: String) -> Result<Vec<u8>, JsValue> {
        let a = self.abs(&p);
        self.k.vfs().snapshot(&a).map_err(|e| errno_err(e, "export", &p))
    }

    pub fn stats(&self) -> String {
        let vfs = self.k.vfs();
        json!({ "bytes": vfs.total_bytes(), "inodes": vfs.inode_count(), "processes": self.k.list_processes().len() })
            .to_string()
    }
}

// ---------------------------------------------------------------------------
// crypto primitives
// ---------------------------------------------------------------------------

enum HashImpl {
    Md5(md5::Md5),
    Sha1(sha1::Sha1),
    Sha224(sha2::Sha224),
    Sha256(sha2::Sha256),
    Sha384(sha2::Sha384),
    Sha512(sha2::Sha512),
}

fn new_hash(alg: &str) -> Option<HashImpl> {
    use sha2::Digest;
    Some(match alg.to_ascii_lowercase().replace('-', "").as_str() {
        "md5" => HashImpl::Md5(md5::Md5::new()),
        "sha1" => HashImpl::Sha1(sha1::Sha1::new()),
        "sha224" => HashImpl::Sha224(sha2::Sha224::new()),
        "sha256" => HashImpl::Sha256(sha2::Sha256::new()),
        "sha384" => HashImpl::Sha384(sha2::Sha384::new()),
        "sha512" => HashImpl::Sha512(sha2::Sha512::new()),
        _ => return None,
    })
}

#[wasm_bindgen]
pub struct Hasher {
    inner: Option<HashImpl>,
}

#[wasm_bindgen]
impl Hasher {
    #[wasm_bindgen(constructor)]
    pub fn new(alg: String) -> Result<Hasher, JsValue> {
        new_hash(&alg)
            .map(|h| Hasher { inner: Some(h) })
            .ok_or_else(|| str_err(&format!("Digest method not supported: {}", alg)))
    }
    pub fn update(&mut self, data: &[u8]) {
        use sha2::Digest;
        match self.inner.as_mut() {
            Some(HashImpl::Md5(h)) => h.update(data),
            Some(HashImpl::Sha1(h)) => h.update(data),
            Some(HashImpl::Sha224(h)) => h.update(data),
            Some(HashImpl::Sha256(h)) => h.update(data),
            Some(HashImpl::Sha384(h)) => h.update(data),
            Some(HashImpl::Sha512(h)) => h.update(data),
            None => {}
        }
    }
    pub fn digest(&mut self) -> Vec<u8> {
        use sha2::Digest;
        match self.inner.take() {
            Some(HashImpl::Md5(h)) => h.finalize().to_vec(),
            Some(HashImpl::Sha1(h)) => h.finalize().to_vec(),
            Some(HashImpl::Sha224(h)) => h.finalize().to_vec(),
            Some(HashImpl::Sha256(h)) => h.finalize().to_vec(),
            Some(HashImpl::Sha384(h)) => h.finalize().to_vec(),
            Some(HashImpl::Sha512(h)) => h.finalize().to_vec(),
            None => Vec::new(),
        }
    }
    /// Clone the running state (Node's `hash.copy()`).
    pub fn copy(&self) -> Hasher {
        Hasher {
            inner: match &self.inner {
                Some(HashImpl::Md5(h)) => Some(HashImpl::Md5(h.clone())),
                Some(HashImpl::Sha1(h)) => Some(HashImpl::Sha1(h.clone())),
                Some(HashImpl::Sha224(h)) => Some(HashImpl::Sha224(h.clone())),
                Some(HashImpl::Sha256(h)) => Some(HashImpl::Sha256(h.clone())),
                Some(HashImpl::Sha384(h)) => Some(HashImpl::Sha384(h.clone())),
                Some(HashImpl::Sha512(h)) => Some(HashImpl::Sha512(h.clone())),
                None => None,
            },
        }
    }
}

enum HmacImpl {
    Md5(hmac::Hmac<md5::Md5>),
    Sha1(hmac::Hmac<sha1::Sha1>),
    Sha256(hmac::Hmac<sha2::Sha256>),
    Sha384(hmac::Hmac<sha2::Sha384>),
    Sha512(hmac::Hmac<sha2::Sha512>),
}

#[wasm_bindgen]
pub struct Hmac {
    inner: Option<HmacImpl>,
}

#[wasm_bindgen]
impl Hmac {
    #[wasm_bindgen(constructor)]
    pub fn new(alg: String, key: &[u8]) -> Result<Hmac, JsValue> {
        use hmac::KeyInit;
        let inner = match alg.to_ascii_lowercase().replace('-', "").as_str() {
            "md5" => HmacImpl::Md5(hmac::Hmac::new_from_slice(key).unwrap()),
            "sha1" => HmacImpl::Sha1(hmac::Hmac::new_from_slice(key).unwrap()),
            "sha256" => HmacImpl::Sha256(hmac::Hmac::new_from_slice(key).unwrap()),
            "sha384" => HmacImpl::Sha384(hmac::Hmac::new_from_slice(key).unwrap()),
            "sha512" => HmacImpl::Sha512(hmac::Hmac::new_from_slice(key).unwrap()),
            _ => return Err(str_err(&format!("Invalid digest: {}", alg))),
        };
        Ok(Hmac { inner: Some(inner) })
    }
    pub fn update(&mut self, data: &[u8]) {
        use hmac::Mac;
        match self.inner.as_mut() {
            Some(HmacImpl::Md5(h)) => h.update(data),
            Some(HmacImpl::Sha1(h)) => h.update(data),
            Some(HmacImpl::Sha256(h)) => h.update(data),
            Some(HmacImpl::Sha384(h)) => h.update(data),
            Some(HmacImpl::Sha512(h)) => h.update(data),
            None => {}
        }
    }
    pub fn digest(&mut self) -> Vec<u8> {
        use hmac::Mac;
        match self.inner.take() {
            Some(HmacImpl::Md5(h)) => h.finalize().into_bytes().to_vec(),
            Some(HmacImpl::Sha1(h)) => h.finalize().into_bytes().to_vec(),
            Some(HmacImpl::Sha256(h)) => h.finalize().into_bytes().to_vec(),
            Some(HmacImpl::Sha384(h)) => h.finalize().into_bytes().to_vec(),
            Some(HmacImpl::Sha512(h)) => h.finalize().into_bytes().to_vec(),
            None => Vec::new(),
        }
    }
}

/// PBKDF2 (Node's `crypto.pbkdf2Sync`).
#[wasm_bindgen]
pub fn pbkdf2(alg: String, password: &[u8], salt: &[u8], iterations: u32, keylen: usize) -> Result<Vec<u8>, JsValue> {
    let mut out = Vec::with_capacity(keylen);
    let mut block = 1u32;
    while out.len() < keylen {
        let mut mac = Hmac::new(alg.clone(), password)?;
        mac.update(salt);
        mac.update(&block.to_be_bytes());
        let mut u = mac.digest();
        let mut t = u.clone();
        for _ in 1..iterations {
            let mut m = Hmac::new(alg.clone(), password)?;
            m.update(&u);
            u = m.digest();
            for (a, b) in t.iter_mut().zip(u.iter()) {
                *a ^= b;
            }
        }
        out.extend_from_slice(&t);
        block += 1;
    }
    out.truncate(keylen);
    Ok(out)
}

// ---------------------------------------------------------------------------
// zlib
// ---------------------------------------------------------------------------

use flate2::write::{DeflateDecoder, DeflateEncoder, GzDecoder, GzEncoder, ZlibDecoder, ZlibEncoder};
use flate2::Compression;
use std::io::Write;

enum Z {
    DeflateEnc(DeflateEncoder<Vec<u8>>),
    ZlibEnc(ZlibEncoder<Vec<u8>>),
    GzEnc(GzEncoder<Vec<u8>>),
    DeflateDec(DeflateDecoder<Vec<u8>>),
    ZlibDec(ZlibDecoder<Vec<u8>>),
    GzDec(GzDecoder<Vec<u8>>),
    /// auto-detect gzip/zlib (Node's `unzip`)
    Unzip(Vec<u8>),
}

/// Streaming (de)compressor. `mode`: deflate, inflate, deflateRaw, inflateRaw, gzip, gunzip, unzip.
#[wasm_bindgen]
pub struct ZStream {
    z: Option<Z>,
}

fn zerr(e: std::io::Error) -> JsValue {
    let err = js_sys::Error::new(&e.to_string());
    let _ = Reflect::set(&err, &"code".into(), &"Z_DATA_ERROR".into());
    let _ = Reflect::set(&err, &"errno".into(), &(-3).into());
    err.into()
}

#[wasm_bindgen]
impl ZStream {
    #[wasm_bindgen(constructor)]
    pub fn new(mode: String, level: i32) -> Result<ZStream, JsValue> {
        let lvl = if (0..=9).contains(&level) { Compression::new(level as u32) } else { Compression::default() };
        let z = match mode.as_str() {
            "deflate" => Z::ZlibEnc(ZlibEncoder::new(Vec::new(), lvl)),
            "deflateRaw" => Z::DeflateEnc(DeflateEncoder::new(Vec::new(), lvl)),
            "gzip" => Z::GzEnc(GzEncoder::new(Vec::new(), lvl)),
            "inflate" => Z::ZlibDec(ZlibDecoder::new(Vec::new())),
            "inflateRaw" => Z::DeflateDec(DeflateDecoder::new(Vec::new())),
            "gunzip" => Z::GzDec(GzDecoder::new(Vec::new())),
            "unzip" => Z::Unzip(Vec::new()),
            _ => return Err(str_err(&format!("unsupported zlib mode {}", mode))),
        };
        Ok(ZStream { z: Some(z) })
    }

    /// Feed input, returning any output produced so far.
    pub fn push(&mut self, data: &[u8]) -> Result<Vec<u8>, JsValue> {
        macro_rules! go {
            ($e:expr) => {{
                $e.write_all(data).map_err(zerr)?;
                Ok(std::mem::take($e.get_mut()))
            }};
        }
        match self.z.as_mut() {
            Some(Z::DeflateEnc(e)) => go!(e),
            Some(Z::ZlibEnc(e)) => go!(e),
            Some(Z::GzEnc(e)) => go!(e),
            Some(Z::DeflateDec(e)) => go!(e),
            Some(Z::ZlibDec(e)) => go!(e),
            Some(Z::GzDec(e)) => go!(e),
            Some(Z::Unzip(buf)) => {
                buf.extend_from_slice(data);
                if buf.len() >= 2 {
                    let pending = std::mem::take(buf);
                    let mut z = if pending[0] == 0x1f && pending[1] == 0x8b {
                        Z::GzDec(GzDecoder::new(Vec::new()))
                    } else {
                        Z::ZlibDec(ZlibDecoder::new(Vec::new()))
                    };
                    let out = match &mut z {
                        Z::GzDec(e) => {
                            e.write_all(&pending).map_err(zerr)?;
                            std::mem::take(e.get_mut())
                        }
                        Z::ZlibDec(e) => {
                            e.write_all(&pending).map_err(zerr)?;
                            std::mem::take(e.get_mut())
                        }
                        _ => unreachable!(),
                    };
                    self.z = Some(z);
                    return Ok(out);
                }
                Ok(Vec::new())
            }
            None => Ok(Vec::new()),
        }
    }

    /// Flush pending output without ending the stream (Z_SYNC_FLUSH).
    pub fn flush(&mut self) -> Result<Vec<u8>, JsValue> {
        macro_rules! fl {
            ($e:expr) => {{
                $e.flush().map_err(zerr)?;
                Ok(std::mem::take($e.get_mut()))
            }};
        }
        match self.z.as_mut() {
            Some(Z::DeflateEnc(e)) => fl!(e),
            Some(Z::ZlibEnc(e)) => fl!(e),
            Some(Z::GzEnc(e)) => fl!(e),
            Some(Z::DeflateDec(e)) => fl!(e),
            Some(Z::ZlibDec(e)) => fl!(e),
            Some(Z::GzDec(e)) => fl!(e),
            _ => Ok(Vec::new()),
        }
    }

    /// Finish the stream, returning the remaining output.
    pub fn finish(&mut self) -> Result<Vec<u8>, JsValue> {
        match self.z.take() {
            Some(Z::DeflateEnc(e)) => e.finish().map_err(zerr),
            Some(Z::ZlibEnc(e)) => e.finish().map_err(zerr),
            Some(Z::GzEnc(e)) => e.finish().map_err(zerr),
            Some(Z::DeflateDec(e)) => e.finish().map_err(zerr),
            Some(Z::ZlibDec(e)) => e.finish().map_err(zerr),
            Some(Z::GzDec(e)) => e.finish().map_err(zerr),
            Some(Z::Unzip(buf)) => {
                if buf.is_empty() {
                    Ok(Vec::new())
                } else {
                    Err(str_err("unexpected end of file"))
                }
            }
            None => Ok(Vec::new()),
        }
    }
}

/// One-shot helper: `zlib(mode, data, level)`.
#[wasm_bindgen]
pub fn zlib(mode: String, data: &[u8], level: i32) -> Result<Vec<u8>, JsValue> {
    let mut z = ZStream::new(mode, level)?;
    let mut out = z.push(data)?;
    out.extend(z.finish()?);
    Ok(out)
}
