//! Worker ⇄ kernel system call interface.
//!
//! Wire format (both directions): `u32 LE json_len | json (UTF-8) | binary payload`.
//!
//! * **Synchronous syscalls** — the worker blocks on `Atomics.wait` until the kernel writes the
//!   response into its SharedArrayBuffer. [`Kernel::syscall`] returns `Some(response)` for
//!   immediate results, or `None` when the result is deferred (e.g. `spawnSync`, `sleep`);
//!   deferred results are delivered with `Host::complete_syscall`.
//! * **Asynchronous messages** — fire-and-forget operations such as stdout writes or socket
//!   sends, handled by [`Kernel::message`].
//!
//! Responses are `{"ok": <value>}` or `{"err": {"code", "errno", "syscall", "path", "message"}}`.

use super::io::{OpenFile, Pipe};
use super::net::Owner;
use super::{Env, Kernel, Pid, ProcKind, SpawnOpts};
use crate::errno::{Errno, SysResult};
use crate::path;
use crate::resolve::{Format, Mode};
use crate::vfs::WriteOpts;
use serde_json::{json, Value};
use std::rc::Rc;

pub struct Req {
    pub op: String,
    pub args: Value,
    pub bin: Vec<u8>,
}

pub fn decode(buf: &[u8]) -> Option<Req> {
    if buf.len() < 4 {
        return None;
    }
    let n = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let json: Value = serde_json::from_slice(buf.get(4..4 + n)?).ok()?;
    let op = json.get("op")?.as_str()?.to_string();
    Some(Req { op, args: json, bin: buf[4 + n..].to_vec() })
}

pub fn encode(v: &Value, bin: &[u8]) -> Vec<u8> {
    let j = serde_json::to_vec(v).unwrap_or_default();
    let mut out = Vec::with_capacity(4 + j.len() + bin.len());
    out.extend_from_slice(&(j.len() as u32).to_le_bytes());
    out.extend_from_slice(&j);
    out.extend_from_slice(bin);
    out
}

pub fn ok(v: Value) -> Vec<u8> {
    encode(&json!({ "ok": v }), &[])
}

pub fn ok_bin(v: Value, bin: &[u8]) -> Vec<u8> {
    encode(&json!({ "ok": v }), bin)
}

pub fn err(e: Errno, syscall: &str, p: Option<&str>) -> Vec<u8> {
    let message = match p {
        Some(p) => format!("{}: {}, {} '{}'", e.code(), e.description(), syscall, p),
        None => format!("{}: {}, {}", e.code(), e.description(), syscall),
    };
    encode(
        &json!({ "err": { "code": e.code(), "errno": e.errno(), "syscall": syscall, "path": p, "message": message } }),
        &[],
    )
}

pub fn err_msg(code: &str, message: &str) -> Vec<u8> {
    encode(&json!({ "err": { "code": code, "message": message } }), &[])
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}
fn b(v: &Value, k: &str) -> bool {
    v.get(k).and_then(|x| x.as_bool()).unwrap_or(false)
}
fn sock(v: &Value) -> u32 {
    n(v, "id").unwrap_or(0.0) as u32
}
fn n(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(|x| x.as_f64())
}

impl Kernel {
    fn proc_cwd(&self, pid: Pid) -> String {
        self.0.procs.borrow().get(&pid).map(|p| p.cwd.clone()).unwrap_or_else(|| "/".into())
    }

    fn proc_env(&self, pid: Pid) -> Env {
        self.0.procs.borrow().get(&pid).map(|p| p.env.clone()).unwrap_or_default()
    }

    /// Handle a synchronous syscall from the main thread of worker `pid`.
    pub fn syscall(&self, pid: Pid, buf: &[u8]) -> Option<Vec<u8>> {
        self.syscall_on(pid, 0, buf)
    }

    /// Handle a synchronous syscall from thread `chan` of worker `pid` (0 = main thread). Threads
    /// share the process' state (fds, cwd, env); only deferred results are routed per channel.
    pub fn syscall_on(&self, pid: Pid, chan: u32, buf: &[u8]) -> Option<Vec<u8>> {
        let Some(req) = decode(buf) else { return Some(err_msg("EINVAL", "malformed syscall")) };
        self.0.cur_chan.set(chan);
        let r = self.syscall_inner(pid, &req);
        self.0.cur_chan.set(0);
        self.flush_watch();
        r
    }

    fn syscall_inner(&self, pid: Pid, req: &Req) -> Option<Vec<u8>> {
        let a = &req.args;
        let cwd = self.proc_cwd(pid);
        let p = |k: &str| path::resolve(&cwd, s(a, k));
        let op = req.op.as_str();
        macro_rules! fs_try {
            ($e:expr, $path:expr) => {
                match $e {
                    Ok(v) => v,
                    Err(e) => return Some(err(e, op, Some(&$path))),
                }
            };
        }
        let resp = match op {
            // ------------------------------------------------------------- fs
            "stat" => {
                let path = p("path");
                let st = if b(a, "lstat") { self.vfs().lstat(&path) } else { self.vfs().stat(&path) };
                match st {
                    Ok(st) => ok(serde_json::to_value(st).unwrap()),
                    Err(e) if b(a, "noThrow") => ok(json!({ "error": e.code() })).into_iter().collect::<Vec<u8>>(),
                    Err(e) => err(e, if b(a, "lstat") { "lstat" } else { "stat" }, Some(&path)),
                }
            }
            "exists" => ok(json!(self.vfs().exists(&p("path")))),
            "access" => {
                let path = p("path");
                fs_try!(self.vfs().stat(&path), path);
                ok(Value::Null)
            }
            "readFile" => {
                let path = p("path");
                let vfs = self.vfs();
                let data = fs_try!(vfs.read_file(&path), path);
                ok_bin(Value::Null, data)
            }
            "writeFile" => {
                let path = p("path");
                let flag = a.get("flag").and_then(|f| f.as_str()).unwrap_or("w");
                let (_, _, mut opts) = fs_try!(super::parse_flags(flag), path);
                opts.create = true;
                fs_try!(self.with_vfs(|v| v.write_file(&path, &req.bin, opts)), path);
                if let Some(mode) = n(a, "mode") {
                    let _ = self.with_vfs(|v| v.chmod(&path, mode as u32));
                }
                ok(Value::Null)
            }
            "readdir" => {
                let path = p("path");
                let entries = fs_try!(self.vfs().readdir_ino(&path), path);
                // `ino: true` (used by node:wasi) adds inode numbers: [name, type, ino]
                if b(a, "ino") {
                    ok(json!(entries.into_iter().map(|(n, t, i)| json!([n, t.as_u8(), i])).collect::<Vec<_>>()))
                } else {
                    ok(json!(entries.into_iter().map(|(n, t, _)| json!([n, t.as_u8()])).collect::<Vec<_>>()))
                }
            }
            "mkdir" => {
                let path = p("path");
                let first = fs_try!(self.with_vfs(|v| v.mkdir(&path, b(a, "recursive"))), path);
                ok(json!(first))
            }
            "rmdir" => {
                let path = p("path");
                if b(a, "recursive") {
                    fs_try!(self.with_vfs(|v| v.rm(&path, true, false)), path);
                } else {
                    fs_try!(self.with_vfs(|v| v.rmdir(&path)), path);
                }
                ok(Value::Null)
            }
            "unlink" => {
                let path = p("path");
                fs_try!(self.with_vfs(|v| v.unlink(&path)), path);
                ok(Value::Null)
            }
            "rm" => {
                let path = p("path");
                fs_try!(self.with_vfs(|v| v.rm(&path, b(a, "recursive"), b(a, "force"))), path);
                ok(Value::Null)
            }
            "rename" => {
                let (from, to) = (p("from"), p("to"));
                fs_try!(self.with_vfs(|v| v.rename(&from, &to)), from);
                ok(Value::Null)
            }
            "copyFile" => {
                let (src, dst) = (p("src"), p("dst"));
                let excl = n(a, "mode").map(|m| (m as u32) & 1 == 1).unwrap_or(false);
                fs_try!(self.with_vfs(|v| v.copy_file(&src, &dst, excl)), src);
                ok(Value::Null)
            }
            "cp" => {
                let (src, dst) = (p("src"), p("dst"));
                fs_try!(self.with_vfs(|v| v.copy_recursive(&src, &dst)), src);
                ok(Value::Null)
            }
            "symlink" => {
                let path = p("path");
                let target = s(a, "target").to_string();
                fs_try!(self.with_vfs(|v| v.symlink(&target, &path)), path);
                ok(Value::Null)
            }
            "readlink" => {
                let path = p("path");
                ok(json!(fs_try!(self.vfs().readlink(&path), path)))
            }
            "link" => {
                let (e, nw) = (p("existing"), p("new"));
                fs_try!(self.with_vfs(|v| v.link(&e, &nw)), e);
                ok(Value::Null)
            }
            "realpath" => {
                let path = p("path");
                ok(json!(fs_try!(self.vfs().realpath(&path), path)))
            }
            "chmod" => {
                let path = p("path");
                fs_try!(self.with_vfs(|v| v.chmod(&path, n(a, "mode").unwrap_or(0o644.into()) as u32)), path);
                ok(Value::Null)
            }
            "utimes" => {
                let path = p("path");
                let now = self.0.host.now();
                fs_try!(
                    self.with_vfs(|v| v.utimes(&path, n(a, "atime").unwrap_or(now), n(a, "mtime").unwrap_or(now))),
                    path
                );
                ok(Value::Null)
            }
            "truncate" => {
                let path = p("path");
                fs_try!(self.with_vfs(|v| v.truncate(&path, n(a, "len").unwrap_or(0.0) as u64)), path);
                ok(Value::Null)
            }
            "mkdtemp" => {
                let prefix = p("prefix");
                let mut i = 0u32;
                loop {
                    let candidate =
                        format!("{}{:06x}", prefix, (self.0.host.now() as u64 ^ (i as u64 * 7919)) & 0xffffff);
                    if !self.vfs().exists(&candidate) {
                        fs_try!(self.with_vfs(|v| v.mkdir(&candidate, false)), candidate);
                        break ok(json!(candidate));
                    }
                    i += 1;
                }
            }
            "open" => {
                let path = p("path");
                let flags = a
                    .get("flags")
                    .map(|f| match f {
                        Value::Number(n) => n.to_string(),
                        Value::String(s) => s.clone(),
                        _ => "r".into(),
                    })
                    .unwrap_or_else(|| "r".into());
                let f = fs_try!(self.open_file(&path, &flags), path);
                let mut procs = self.0.procs.borrow_mut();
                let Some(proc) = procs.get_mut(&pid) else { return Some(err(Errno::ESRCH, "open", None)) };
                let fd = proc.next_fd;
                proc.next_fd += 1;
                proc.fds.insert(fd, f);
                ok(json!(fd))
            }
            "close" => {
                let fd = n(a, "fd").unwrap_or(-1.0) as i32;
                let removed =
                    self.0.procs.borrow_mut().get_mut(&pid).and_then(|p| if fd > 2 { p.fds.remove(&fd) } else { None });
                match removed {
                    Some(_) => ok(Value::Null),
                    None if (0..=2).contains(&fd) => ok(Value::Null),
                    None => err(Errno::EBADF, "close", None),
                }
            }
            "read" => {
                let fd = n(a, "fd").unwrap_or(-1.0) as i32;
                let Some(f) = self.proc_fd(pid, fd) else { return Some(err(Errno::EBADF, "read", None)) };
                let len = n(a, "len").unwrap_or(65536.0) as usize;
                match &*f {
                    OpenFile::File(h) => {
                        let vfs = self.vfs();
                        let pos = n(a, "pos").filter(|p| *p >= 0.0).map(|p| p as u64);
                        let off = pos.unwrap_or(h.pos.get());
                        let data = fs_try!(vfs.read_at(h.ino, off, len), h.path.clone());
                        if pos.is_none() {
                            h.pos.set(off + data.len() as u64);
                        }
                        ok_bin(Value::Null, data)
                    }
                    OpenFile::Null => ok_bin(Value::Null, &[]),
                    _ => {
                        // Blocking read from a pipe/tty: defer.
                        let (k, chan) = (self.clone(), self.0.cur_chan.get());
                        self.spawn_task(async move {
                            let data = k.read_fd(f, len).await.unwrap_or_default();
                            k.0.host.complete_syscall(pid, chan, ok_bin(Value::Null, &data));
                        });
                        return None;
                    }
                }
            }
            "write" => {
                let fd = n(a, "fd").unwrap_or(-1.0) as i32;
                let Some(f) = self.proc_fd(pid, fd) else { return Some(err(Errno::EBADF, "write", None)) };
                if let (OpenFile::File(h), Some(pos)) = (&*f, n(a, "pos").filter(|p| *p >= 0.0)) {
                    let w = fs_try!(self.with_vfs(|v| v.write_at(h.ino, pos as u64, &req.bin)), h.path.clone());
                    ok(json!(w))
                } else {
                    match self.write_fd(&f, &req.bin) {
                        Ok(w) => ok(json!(w)),
                        Err(e) => err(e, "write", None),
                    }
                }
            }
            "fstat" => {
                let fd = n(a, "fd").unwrap_or(-1.0) as i32;
                let Some(f) = self.proc_fd(pid, fd) else { return Some(err(Errno::EBADF, "fstat", None)) };
                match &*f {
                    OpenFile::File(h) => {
                        ok(serde_json::to_value(fs_try!(self.vfs().stat_ino(h.ino), h.path.clone())).unwrap())
                    }
                    other => {
                        ok(json!({ "type": other.kind(), "size": 0, "mode": 0o020666, "ino": 0, "dev": 0, "nlink": 1,
                        "uid": 1000, "gid": 1000, "rdev": 0, "blksize": 4096, "blocks": 0,
                        "atimeMs": 0, "mtimeMs": 0, "ctimeMs": 0, "birthtimeMs": 0, "isTTY": other.is_tty() }))
                    }
                }
            }
            "ftruncate" => {
                let fd = n(a, "fd").unwrap_or(-1.0) as i32;
                let Some(f) = self.proc_fd(pid, fd) else { return Some(err(Errno::EBADF, "ftruncate", None)) };
                if let OpenFile::File(h) = &*f {
                    fs_try!(
                        self.with_vfs(|v| v.truncate_ino(h.ino, n(a, "len").unwrap_or(0.0) as u64)),
                        h.path.clone()
                    );
                }
                ok(Value::Null)
            }
            "watch" => {
                let path = p("path");
                ok(json!(fs_try!(self.add_watcher(Some(pid), &path, b(a, "recursive")), path)))
            }
            "unwatch" => {
                self.remove_watcher(n(a, "id").unwrap_or(0.0) as u32);
                ok(Value::Null)
            }
            // -------------------------------------------------------- modules
            "resolve" => {
                let from = p("from");
                let mode = if s(a, "mode") == "import" { Mode::Import } else { Mode::Require };
                match self.0.resolver.resolve(&self.vfs(), s(a, "spec"), &from, mode) {
                    Ok(r) => ok(serde_json::to_value(r).unwrap()),
                    Err(e) => encode(&json!({ "err": { "code": e.code, "message": e.message } }), &[]),
                }
            }
            "loadCjs" => {
                // Resolve (unless an absolute path is given) and read source in one round trip.
                let resolved = if let Some(abs) = a.get("path").and_then(|v| v.as_str()) {
                    let vfs = self.vfs();
                    match vfs.realpath(abs) {
                        Ok(rp) => {
                            Ok(crate::resolve::Resolved { format: self.0.resolver.format_of(&vfs, &rp), path: rp })
                        }
                        Err(_) => Err(crate::resolve::ResolveError {
                            code: "MODULE_NOT_FOUND",
                            message: format!("Cannot find module '{}'", abs),
                        }),
                    }
                } else {
                    let from = p("from");
                    self.0.resolver.resolve(&self.vfs(), s(a, "spec"), &from, Mode::Require)
                };
                match resolved {
                    Err(e) => encode(&json!({ "err": { "code": e.code, "message": e.message } }), &[]),
                    Ok(r) => match r.format {
                        Format::Builtin | Format::Addon => ok(serde_json::to_value(&r).unwrap()),
                        _ => {
                            let vfs = self.vfs();
                            let src = fs_try!(vfs.read_file(&r.path), r.path.clone());
                            let (format, code) = crate::modserve::prepare_for_require(&r.path, r.format, src);
                            ok_bin(json!({ "path": r.path, "format": format }), code.as_bytes())
                        }
                    },
                }
            }
            "rewriteCjs" => {
                let src = String::from_utf8_lossy(&req.bin);
                let out = owc_jsmod::rewrite_cjs(&src);
                ok_bin(Value::Null, out.as_bytes())
            }
            "registerBuiltins" => {
                if let Some(map) = a.get("exports").and_then(|e| e.as_object()) {
                    let mut cfg = self.0.config.borrow_mut();
                    for (k, v) in map {
                        let names = v
                            .as_array()
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();
                        cfg.builtin_exports.insert(k.clone(), names);
                    }
                }
                ok(Value::Null)
            }
            // ------------------------------------------------------ processes
            "spawn" => match self.sys_spawn(pid, a, false, &req.bin) {
                Ok(Some(v)) => ok(v),
                Ok(None) => return None,
                Err(e) => err(e, "spawn", a.get("argv").and_then(|v| v.get(0)).and_then(|v| v.as_str())),
            },
            "spawnSync" => match self.sys_spawn(pid, a, true, &req.bin) {
                Ok(Some(v)) => ok(v),
                Ok(None) => return None,
                Err(e) => err(e, "spawnSync", a.get("argv").and_then(|v| v.get(0)).and_then(|v| v.as_str())),
            },
            "kill" => {
                let target = n(a, "pid").unwrap_or(0.0) as i64;
                let sig = a.get("signal").and_then(|s| s.as_str()).unwrap_or("SIGTERM").to_string();
                let r = if target < 0 {
                    self.signal_group((-target) as Pid, &sig);
                    Ok(())
                } else if target == 0 {
                    let pg = self.0.procs.borrow().get(&pid).map(|p| p.pgid).unwrap_or(pid);
                    self.signal_group(pg, &sig);
                    Ok(())
                } else {
                    self.signal(target as Pid, &sig)
                };
                match r {
                    Ok(()) => ok(Value::Null),
                    Err(e) => err(e, "kill", None),
                }
            }
            "chdir" => {
                let path = p("path");
                let real = fs_try!(self.vfs().realpath(&path), path);
                if !self.vfs().is_dir(&real) {
                    return Some(err(Errno::ENOTDIR, "chdir", Some(&path)));
                }
                self.set_cwd(pid, &real);
                ok(json!(real))
            }
            "signals" => {
                if let Some(list) = a.get("list").and_then(|l| l.as_array()) {
                    if let Some(proc) = self.0.procs.borrow_mut().get_mut(&pid) {
                        if let ProcKind::Worker { signals, .. } = &mut proc.kind {
                            *signals = list.iter().filter_map(|v| v.as_str().map(String::from)).collect();
                        }
                    }
                }
                ok(Value::Null)
            }
            "ttyRaw" => {
                let fd = n(a, "fd").unwrap_or(0.0) as i32;
                if let Some(t) = self.proc_fd(pid, fd).and_then(|f| f.tty().cloned()) {
                    t.set_raw(b(a, "raw"));
                }
                ok(Value::Null)
            }
            "ttySize" => {
                let fd = n(a, "fd").unwrap_or(1.0) as i32;
                match self.proc_fd(pid, fd).and_then(|f| f.tty().cloned()) {
                    Some(t) => ok(json!({ "columns": t.cols.get(), "rows": t.rows.get() })),
                    None => err(Errno::EBADF, "ttySize", None),
                }
            }
            "ps" => ok(json!(self.list_processes())),
            "sleep" => {
                let ms = n(a, "ms").unwrap_or(0.0);
                let (k, chan) = (self.clone(), self.0.cur_chan.get());
                self.spawn_task(async move {
                    k.0.host.sleep(ms).await;
                    k.0.host.complete_syscall(pid, chan, ok(Value::Null));
                });
                return None;
            }
            "exit" => {
                self.exit(pid, n(a, "code").unwrap_or(0.0) as i32, None);
                return None;
            }
            // ------------------------------------------------------- network
            "listen" => {
                let port = n(a, "port").unwrap_or(0.0) as u16;
                match self.net_listen(pid, port) {
                    Ok(p) => ok(json!(p)),
                    Err(e) => err(e, "listen", None),
                }
            }
            "unlisten" => {
                self.net_unlisten(pid, n(a, "port").unwrap_or(0.0) as u16);
                ok(Value::Null)
            }
            "connect" => {
                match self.net_connect(Owner::Worker(pid, self.0.cur_chan.get()), n(a, "port").unwrap_or(0.0) as u16) {
                    Ok(id) => ok(json!(id)),
                    Err(e) => err(e, "connect", None),
                }
            }
            // Blocking sockets (blocking.rs). Only blockPoll waits.
            "blockListen" => match self.blocking_listen(pid, n(a, "port").unwrap_or(0.0) as u16) {
                Ok(p) => ok(json!(p)),
                Err(e) => err(e, "listen", None),
            },
            "blockAccept" => match self.blocking_accept(pid, n(a, "port").unwrap_or(0.0) as u16) {
                Ok((id, port)) => ok(json!({ "id": id, "remotePort": port })),
                Err(e) => err(e, "accept", None),
            },
            "blockConnect" => match self.blocking_connect(pid, n(a, "port").unwrap_or(0.0) as u16) {
                Ok(id) => ok(json!(id)),
                Err(e) => err(e, "connect", None),
            },
            "blockRecv" => match self.blocking_recv(sock(a), n(a, "len").unwrap_or(65536.0) as usize, b(a, "peek")) {
                Ok(d) => ok_bin(Value::Null, &d),
                Err(e) => err(e, "recv", None),
            },
            "blockSend" => match self.blocking_send(sock(a), req.bin.clone()) {
                Ok(w) => ok(json!(w)),
                Err(e) => err(e, "send", None),
            },
            "blockShutdown" => {
                self.net_end(sock(a));
                ok(Value::Null)
            }
            "blockClose" => {
                self.blocking_close(sock(a));
                ok(Value::Null)
            }
            "blockPoll" => {
                let list = |k: &str| -> Vec<u32> {
                    let items = a.get(k).and_then(|v| v.as_array());
                    items.map(|v| v.iter().filter_map(|x| x.as_u64()).map(|x| x as u32).collect()).unwrap_or_default()
                };
                let ports = list("ports").into_iter().map(|p| p as u16).collect();
                let wait = self.blocking_poll(ports, list("socks"), n(a, "timeout").filter(|t| *t >= 0.0));
                let (k, chan) = (self.clone(), self.0.cur_chan.get());
                self.spawn_task(async move {
                    let r = wait.await;
                    k.0.host.complete_syscall(pid, chan, ok(json!({ "ports": r.ports, "socks": r.socks })));
                });
                return None;
            }
            "listenUnix" => {
                let path = p("path");
                match self.net_listen_unix(pid, &path) {
                    Ok(()) => ok(json!(path)),
                    Err(e) => err(e, "listen", Some(&path)),
                }
            }
            "unlistenUnix" => {
                self.net_unlisten_unix(pid, &p("path"));
                ok(Value::Null)
            }
            "connectUnix" => {
                let path = p("path");
                match self.net_connect_unix(Owner::Worker(pid, self.0.cur_chan.get()), &path) {
                    Ok(id) => ok(json!(id)),
                    Err(e) => err(e, "connect", Some(&path)),
                }
            }
            "info" => {
                let cfg = self.0.config.borrow();
                ok(json!({ "workdir": cfg.workdir, "hostname": cfg.hostname, "registry": cfg.registry }))
            }
            _ => err(Errno::ENOSYS, op, None),
        };
        Some(resp)
    }

    /// Handle an asynchronous (fire-and-forget) message from the main thread of worker `pid`.
    pub fn message(&self, pid: Pid, buf: &[u8]) {
        self.message_on(pid, 0, buf)
    }

    /// Handle an asynchronous message from thread `chan` of worker `pid`.
    pub fn message_on(&self, pid: Pid, chan: u32, buf: &[u8]) {
        self.0.cur_chan.set(chan);
        self.message_inner(pid, chan, buf);
        self.0.cur_chan.set(0);
    }

    fn message_inner(&self, pid: Pid, chan: u32, buf: &[u8]) {
        let Some(req) = decode(buf) else { return };
        let a = &req.args;
        match req.op.as_str() {
            "write" => {
                let fd = n(a, "fd").unwrap_or(1.0) as i32;
                if let Some(f) = self.proc_fd(pid, fd) {
                    let _ = self.write_fd(&f, &req.bin);
                }
            }
            "stdinStart" => {
                let already = matches!(
                    self.0.procs.borrow().get(&pid).map(|p| &p.kind),
                    Some(ProcKind::Worker { stdin_pump: Some(_), .. })
                );
                if already {
                    return;
                }
                let Some(f) = self.proc_fd(pid, 0) else { return };
                let k = self.clone();
                let (handle, reg) = futures::future::AbortHandle::new_pair();
                let fut = futures::future::Abortable::new(
                    async move {
                        loop {
                            let data = k.read_fd(f.clone(), 65536).await.unwrap_or_default();
                            if data.is_empty() {
                                k.0.host.post(pid, 0, json!({ "t": "stdinEnd" }), None);
                                break;
                            }
                            k.0.host.post(pid, 0, json!({ "t": "stdin" }), Some(data));
                        }
                        if let Some(p) = k.0.procs.borrow_mut().get_mut(&pid) {
                            if let ProcKind::Worker { stdin_pump, .. } = &mut p.kind {
                                *stdin_pump = None;
                            }
                        }
                    },
                    reg,
                );
                if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
                    if let ProcKind::Worker { stdin_pump, .. } = &mut p.kind {
                        *stdin_pump = Some(handle);
                    }
                }
                self.spawn_task(async move {
                    let _ = fut.await;
                });
            }
            "stdinStop" => {
                if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
                    if let ProcKind::Worker { stdin_pump, .. } = &mut p.kind {
                        if let Some(h) = stdin_pump.take() {
                            h.abort();
                        }
                    }
                }
            }
            "readAsync" => {
                // Non-blocking read for pipes/ttys (callback-style fs.read): result is posted back.
                let fd = n(a, "fd").unwrap_or(0.0) as i32;
                let len = n(a, "len").unwrap_or(65536.0) as usize;
                let id = n(a, "id").unwrap_or(0.0);
                let Some(f) = self.proc_fd(pid, fd) else {
                    self.0.host.post(pid, chan, json!({ "t": "readResult", "id": id, "error": "EBADF" }), None);
                    return;
                };
                let k = self.clone();
                self.spawn_owned_task(pid, async move {
                    match k.read_fd(f, len).await {
                        Ok(d) => k.0.host.post(pid, chan, json!({ "t": "readResult", "id": id }), Some(d)),
                        Err(e) => {
                            k.0.host.post(pid, chan, json!({ "t": "readResult", "id": id, "error": e.code() }), None)
                        }
                    }
                });
            }
            "childWrite" => {
                let cpid = n(a, "pid").unwrap_or(0.0) as Pid;
                let f = self.0.procs.borrow().get(&pid).and_then(|p| p.child_stdin.get(&cpid).cloned());
                if let Some(f) = f {
                    let _ = self.write_fd(&f, &req.bin);
                }
            }
            "childEnd" => {
                let cpid = n(a, "pid").unwrap_or(0.0) as Pid;
                if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
                    p.child_stdin.remove(&cpid);
                }
            }
            // IPC (child_process.fork): `pid` set = parent -> that child; absent = child -> its parent.
            // The payload (JSON text, Node's default serialization) is passed through untouched.
            "ipcSend" => match n(a, "pid").map(|p| p as Pid) {
                Some(cpid) => {
                    let ok = self.0.procs.borrow().get(&cpid).map(|c| c.ipc_parent == Some(pid)).unwrap_or(false);
                    if ok {
                        self.0.host.post(cpid, 0, json!({ "t": "ipc" }), Some(req.bin.clone()));
                    }
                }
                None => {
                    let parent = self.0.procs.borrow().get(&pid).and_then(|p| p.ipc_parent);
                    if let Some(pp) = parent.filter(|pp| self.is_alive(*pp)) {
                        self.0.host.post(
                            pp,
                            self.parent_chan(pid),
                            json!({ "t": "childIpc", "pid": pid }),
                            Some(req.bin.clone()),
                        );
                    }
                }
            },
            "ipcDisconnect" => match n(a, "pid").map(|p| p as Pid) {
                Some(cpid) => {
                    let was = self
                        .0
                        .procs
                        .borrow_mut()
                        .get_mut(&cpid)
                        .filter(|c| c.ipc_parent == Some(pid))
                        .map(|c| c.ipc_parent.take())
                        .is_some();
                    if was {
                        self.0.host.post(cpid, 0, json!({ "t": "ipcDisconnect" }), None);
                    }
                }
                None => {
                    let parent = self.0.procs.borrow_mut().get_mut(&pid).and_then(|p| p.ipc_parent.take());
                    if let Some(pp) = parent {
                        self.0.host.post(
                            pp,
                            self.parent_chan(pid),
                            json!({ "t": "childIpcDisconnect", "pid": pid }),
                            None,
                        );
                    }
                }
            },
            "sockWrite" => self.net_send(n(a, "id").unwrap_or(0.0) as u32, req.bin),
            "sockEnd" => self.net_end(n(a, "id").unwrap_or(0.0) as u32),
            "sockClose" => self.net_close(n(a, "id").unwrap_or(0.0) as u32),
            "exit" => {
                let code = n(a, "code").unwrap_or(0.0) as i32;
                self.exit(pid, code, a.get("signal").and_then(|s| s.as_str()).map(String::from));
            }
            "event" => {
                // Runtime-originated container events (e.g. xdg-open).
                let name = s(a, "name").to_string();
                self.0.host.event(&name, a.get("data").cloned().unwrap_or(Value::Null));
            }
            _ => {}
        }
        self.flush_watch();
    }

    /// `child_process.spawn` / `spawnSync` from a worker.
    fn sys_spawn(&self, parent: Pid, a: &Value, sync: bool, input: &[u8]) -> SysResult<Option<Value>> {
        let argv: Vec<String> = a
            .get("argv")
            .and_then(|v| v.as_array())
            .map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if argv.is_empty() {
            return Err(Errno::EINVAL);
        }
        let cwd = a
            .get("cwd")
            .and_then(|c| c.as_str())
            .map(|c| path::resolve(&self.proc_cwd(parent), c))
            .unwrap_or_else(|| self.proc_cwd(parent));
        if !self.vfs().is_dir(&cwd) {
            return Err(Errno::ENOENT);
        }
        let env: Env = match a.get("env").and_then(|e| e.as_object()) {
            Some(o) => o.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect(),
            None => self.proc_env(parent),
        };
        let stdio: Vec<String> = (0..3)
            .map(|i| {
                a.get("stdio")
                    .and_then(|s| s.get(i))
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        Value::Number(n) => format!("fd:{}", n),
                        Value::Null => "pipe".into(),
                        _ => "pipe".into(),
                    })
                    .unwrap_or_else(|| "pipe".into())
            })
            .collect();
        let detached = b(a, "detached");
        let parent_pgid = self.0.procs.borrow().get(&parent).map(|p| p.pgid).unwrap_or(parent);

        if sync {
            let (in_r, in_w) = Pipe::new();
            let stdin: Rc<OpenFile> = match stdio[0].as_str() {
                "inherit" => self.proc_fd(parent, 0).unwrap_or(Rc::new(OpenFile::Null)),
                "ignore" => Rc::new(OpenFile::Null),
                _ => {
                    let _ = in_w.write(input);
                    Rc::new(OpenFile::PipeR(in_r))
                }
            };
            drop(in_w);
            let (out_r, out_w) = Pipe::new();
            let (err_r, err_w) = Pipe::new();
            let mk = |i: usize, w: super::io::PipeWriter| -> Rc<OpenFile> {
                match stdio[i].as_str() {
                    "inherit" => self.proc_fd(parent, i as i32).unwrap_or(Rc::new(OpenFile::Null)),
                    "ignore" => Rc::new(OpenFile::Null),
                    _ => Rc::new(OpenFile::PipeW(w)),
                }
            };
            let stdout = mk(1, out_w);
            let stderr = mk(2, err_w);
            let cpid =
                self.spawn(SpawnOpts { argv, cwd, env, stdin, stdout, stderr, ppid: parent, pgid: Some(parent_pgid) })?;
            let (k, chan) = (self.clone(), self.0.cur_chan.get());
            let exit = self.exit_cell(cpid).ok_or(Errno::ESRCH)?;
            let timeout = n(a, "timeout").filter(|t| *t > 0.0);
            if let Some(ms) = timeout {
                let k2 = self.clone();
                self.spawn_task(async move {
                    k2.0.host.sleep(ms).await;
                    if k2.is_alive(cpid) {
                        let _ = k2.signal(cpid, "SIGTERM");
                    }
                });
            }
            self.spawn_task(async move {
                let collect = |r: super::io::PipeReader| async move {
                    let mut all = Vec::new();
                    loop {
                        let d = r.0.read(1 << 16).await;
                        if d.is_empty() {
                            break all;
                        }
                        all.extend(d);
                    }
                };
                let (o, e, code) = futures::join!(collect(out_r), collect(err_r), super::WaitExit(exit.clone()));
                let signal = exit.signal();
                let mut bin = o.clone();
                bin.extend_from_slice(&e);
                let status = if signal.is_some() { Value::Null } else { json!(code) };
                k.0.host.complete_syscall(
                    parent,
                    chan,
                    ok_bin(json!({ "pid": cpid, "status": status, "signal": signal, "stdoutLen": o.len(), "stderrLen": e.len() }), &bin),
                );
            });
            return Ok(None);
        }

        // Asynchronous spawn: wire up pipes and forwarders back to the parent worker.
        let mut parent_stdin_w = None;
        let stdin: Rc<OpenFile> = match stdio[0].as_str() {
            "inherit" => self.proc_fd(parent, 0).unwrap_or(Rc::new(OpenFile::Null)),
            "ignore" => Rc::new(OpenFile::Null),
            s if s.starts_with("fd:") => {
                self.proc_fd(parent, s[3..].parse().unwrap_or(0)).unwrap_or(Rc::new(OpenFile::Null))
            }
            _ => {
                let (r, w) = Pipe::new();
                parent_stdin_w = Some(Rc::new(OpenFile::PipeW(w)));
                Rc::new(OpenFile::PipeR(r))
            }
        };
        let mut readers = Vec::new();
        let mut mk = |i: usize| -> Rc<OpenFile> {
            match stdio[i].as_str() {
                "inherit" => self.proc_fd(parent, i as i32).unwrap_or(Rc::new(OpenFile::Null)),
                "ignore" => Rc::new(OpenFile::Null),
                s if s.starts_with("fd:") => {
                    self.proc_fd(parent, s[3..].parse().unwrap_or(1)).unwrap_or(Rc::new(OpenFile::Null))
                }
                _ => {
                    let (r, w) = Pipe::new();
                    readers.push((i, r));
                    Rc::new(OpenFile::PipeW(w))
                }
            }
        };
        let stdout = mk(1);
        let stderr = mk(2);
        let cpid = self.spawn(SpawnOpts {
            argv,
            cwd,
            env,
            stdin,
            stdout,
            stderr,
            ppid: parent,
            pgid: if detached { None } else { Some(parent_pgid) },
        })?;
        if let Some(w) = parent_stdin_w {
            if let Some(p) = self.0.procs.borrow_mut().get_mut(&parent) {
                p.child_stdin.insert(cpid, w);
            }
        }
        // Child events go to the thread that spawned it.
        let chan = self.0.cur_chan.get();
        if let Some(p) = self.0.procs.borrow_mut().get_mut(&cpid) {
            p.parent_chan = chan;
        }
        for (fd, r) in readers {
            let k = self.clone();
            self.spawn_owned_task(parent, async move {
                loop {
                    let d = r.0.read(1 << 16).await;
                    if d.is_empty() {
                        k.0.host.post(parent, chan, json!({ "t": "childEnd", "pid": cpid, "fd": fd }), None);
                        break;
                    }
                    k.0.host.post(parent, chan, json!({ "t": "childData", "pid": cpid, "fd": fd }), Some(d));
                }
            });
        }
        if let Some(exit) = self.exit_cell(cpid) {
            let k = self.clone();
            self.spawn_owned_task(parent, async move {
                let code = super::WaitExit(exit.clone()).await;
                let signal = exit.signal();
                if let Some(p) = k.0.procs.borrow_mut().get_mut(&parent) {
                    p.child_stdin.remove(&cpid);
                }
                k.0.host.post(
                    parent,
                    chan,
                    json!({ "t": "childExit", "pid": cpid, "code": if signal.is_some() { Value::Null } else { json!(code) }, "signal": signal }),
                    None,
                );
            });
        }
        Ok(Some(json!({ "pid": cpid })))
    }

    /// Embedder fs API helper: write a file creating parents.
    pub fn api_write_file(&self, p: &str, data: &[u8], append: bool) -> SysResult<()> {
        let abs = path::resolve(&self.workdir(), p);
        self.with_vfs(|v| {
            v.write_file(&abs, data, WriteOpts { create: true, truncate: !append, append, exclusive: false })
        })
    }
}
