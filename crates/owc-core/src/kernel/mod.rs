//! The OpenWebContainer kernel.
//!
//! A single-threaded, event-driven kernel that owns all shared state of the container:
//! the virtual filesystem, the process table, file descriptors / pipes / TTYs, the
//! virtual TCP network and filesystem watchers. Processes are either:
//!
//! * **worker processes** — Node.js programs running in a browser Web Worker. They talk to
//!   the kernel with synchronous syscalls (SharedArrayBuffer + Atomics.wait on their side)
//!   and asynchronous messages (see [`syscall`]).
//! * **native processes** — programs implemented in Rust inside the kernel (the shell, npm,
//!   coreutils). They are async tasks with their own pid and stdio.

pub mod blocking;
pub mod host;
pub mod io;
pub mod net;
pub mod syscall;

use crate::errno::{Errno, SysResult};
use crate::path;
use crate::resolve::Resolver;
use crate::vfs::{ChangeKind, FileType, Vfs, WriteOpts};
use futures::future::{AbortHandle, Abortable, LocalBoxFuture};
use host::Host;
use io::{FileHandle, OpenFile, Pipe, Tty, TtyAction};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

pub type Pid = u32;
/// A thread of a worker process: 0 = its main thread, otherwise a `worker_threads` thread id.
pub type Chan = u32;
pub type Env = BTreeMap<String, String>;
pub type NativeMain = fn(Ctx) -> LocalBoxFuture<'static, i32>;

pub const NODE_VERSION: &str = "v26.14.0";
pub const NPM_VERSION: &str = "11.21.3"; // bundled with Node 26.14.0
pub const BUILTIN_MARKER: &str = "#!/usr/bin/env -S owc-builtin ";

// ---------------------------------------------------------------------------
// Exit notification
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct ExitCell {
    code: Cell<Option<i32>>,
    signal: RefCell<Option<String>>,
    wakers: RefCell<Vec<Waker>>,
}

impl ExitCell {
    fn set(&self, code: i32, signal: Option<String>) {
        self.code.set(Some(code));
        *self.signal.borrow_mut() = signal;
        for w in self.wakers.borrow_mut().drain(..) {
            w.wake();
        }
    }
    pub fn code(&self) -> Option<i32> {
        self.code.get()
    }
    pub fn signal(&self) -> Option<String> {
        self.signal.borrow().clone()
    }
}

pub struct WaitExit(pub Rc<ExitCell>);

impl Future for WaitExit {
    type Output = i32;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<i32> {
        match self.0.code.get() {
            Some(c) => Poll::Ready(c),
            None => {
                self.0.wakers.borrow_mut().push(cx.waker().clone());
                Poll::Pending
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

pub enum ProcKind {
    Worker { signals: HashSet<String>, stdin_pump: Option<AbortHandle> },
    Native { abort: Option<AbortHandle> },
}

pub struct Process {
    pub pid: Pid,
    pub ppid: Pid,
    pub pgid: Pid,
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: Env,
    pub fds: BTreeMap<i32, Rc<OpenFile>>,
    pub next_fd: i32,
    pub kind: ProcKind,
    pub exit: Rc<ExitCell>,
    /// Helper tasks (pipe pumps) owned by this process, aborted when it exits.
    pub tasks: Vec<AbortHandle>,
    /// Write ends of piped child stdins, keyed by child pid.
    pub child_stdin: HashMap<Pid, Rc<OpenFile>>,
    /// For API-spawned processes without a terminal: the write end of their stdin.
    pub api_stdin: Option<Rc<OpenFile>>,
    /// Parent of an IPC channel (`child_process.fork` / `stdio: [..., "ipc"]`), while connected.
    pub ipc_parent: Option<Pid>,
    /// Thread of the parent that spawned this process (receives its child_process events).
    pub parent_chan: Chan,
    pub started: f64,
}

impl Process {
    pub fn is_worker(&self) -> bool {
        matches!(self.kind, ProcKind::Worker { .. })
    }
}

#[derive(Clone)]
pub struct SpawnOpts {
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: Env,
    pub stdin: Rc<OpenFile>,
    pub stdout: Rc<OpenFile>,
    pub stderr: Rc<OpenFile>,
    pub ppid: Pid,
    /// Process group to join; `None` = new group led by the new process.
    pub pgid: Option<Pid>,
}

/// Native process context handed to Rust-implemented programs.
pub struct Ctx {
    pub k: Kernel,
    pub pid: Pid,
    pub argv: Vec<String>,
    pub env: Env,
    pub cwd: String,
    pub stdin: Rc<OpenFile>,
    pub stdout: Rc<OpenFile>,
    pub stderr: Rc<OpenFile>,
}

impl Ctx {
    pub fn out(&self, s: &str) {
        let _ = self.k.write_fd(&self.stdout, s.as_bytes());
    }
    pub fn out_bytes(&self, b: &[u8]) {
        let _ = self.k.write_fd(&self.stdout, b);
    }
    pub fn err(&self, s: &str) {
        let _ = self.k.write_fd(&self.stderr, s.as_bytes());
    }
    pub async fn read(&self, max: usize) -> Vec<u8> {
        self.k.read_fd(self.stdin.clone(), max).await.unwrap_or_default()
    }
    pub async fn read_all(&self) -> Vec<u8> {
        let mut all = Vec::new();
        loop {
            let chunk = self.read(65536).await;
            if chunk.is_empty() {
                return all;
            }
            all.extend(chunk);
        }
    }
    pub fn abs(&self, p: &str) -> String {
        let p = if p == "~" || p.starts_with("~/") {
            format!("{}{}", self.env.get("HOME").cloned().unwrap_or_default(), &p[1..])
        } else {
            p.to_string()
        };
        path::resolve(&self.cwd, &p)
    }
    pub fn stdout_is_tty(&self) -> bool {
        self.stdout.is_tty()
    }
    pub fn columns(&self) -> u16 {
        self.stdout.tty().map(|t| t.cols.get()).unwrap_or(80)
    }
    pub fn name(&self) -> &str {
        self.argv.first().map(|s| s.as_str()).unwrap_or("")
    }
}

pub struct Config {
    pub workdir: String,
    pub home: String,
    pub registry: String,
    /// (from, to) prefix rewrite applied to tarball URLs (e.g. to route through a proxy).
    pub tarball_rewrite: Option<(String, String)>,
    pub env: Env,
    pub hostname: String,
    /// Builtin module name -> export names, registered by the worker runtime.
    pub builtin_exports: HashMap<String, Vec<String>>,
}

pub struct Watcher {
    pub id: u32,
    pub owner: Option<(Pid, Chan)>,
    pub path: String,
    pub recursive: bool,
    pub is_dir: bool,
}

pub struct KernelInner {
    pub host: Rc<dyn Host>,
    pub vfs: RefCell<Vfs>,
    pub resolver: Resolver,
    pub procs: RefCell<BTreeMap<Pid, Process>>,
    zombies: RefCell<HashMap<Pid, Rc<ExitCell>>>,
    next_pid: Cell<Pid>,
    /// Syscall channel (thread) of the syscall being handled: 0 = a process' main thread,
    /// otherwise a `worker_threads` thread id. Deferred results are delivered to it.
    pub(crate) cur_chan: Cell<u32>,
    pub config: RefCell<Config>,
    pub net: RefCell<net::Net>,
    watchers: RefCell<Vec<Watcher>>,
    next_id: Cell<u32>,
    ttys: RefCell<HashMap<u32, Rc<Tty>>>,
    /// Controlling-terminal session leaders (processes spawned with `terminal`) -> their TTY.
    sessions: RefCell<HashMap<Pid, Rc<Tty>>>,
}

#[derive(Clone)]
pub struct Kernel(pub Rc<KernelInner>);

pub enum Exec {
    Native(NativeMain),
    Node,
}

impl Kernel {
    pub fn new(host: Rc<dyn Host>, workdir_name: &str) -> Kernel {
        let h2 = host.clone();
        let vfs = Vfs::new(Box::new(move || h2.now()));
        let workdir = format!("/home/{}", workdir_name);
        let mut env = Env::new();
        env.insert("PATH".into(), "/usr/local/bin:/usr/bin:/bin:/home/.npm-global/bin".into());
        env.insert("HOME".into(), workdir.clone());
        env.insert("USER".into(), "user".into());
        env.insert("SHELL".into(), "/bin/jsh".into());
        env.insert("TERM".into(), "xterm-256color".into());
        env.insert("COLORTERM".into(), "truecolor".into());
        env.insert("LANG".into(), "en_US.UTF-8".into());
        env.insert("NODE_ENV".into(), "development".into());
        env.insert("PWD".into(), workdir.clone());
        env.insert("TMPDIR".into(), "/tmp".into());
        env.insert("HOSTNAME".into(), "openwebcontainer".into());
        // worker_threads.Worker is not available yet: make esbuild use its synchronous
        // child-process path for transformSync/buildSync (used by tsx and other loaders).
        env.insert("ESBUILD_WORKER_THREADS".into(), "0".into());
        let k = Kernel(Rc::new(KernelInner {
            host,
            vfs: RefCell::new(vfs),
            resolver: Resolver::new(),
            procs: RefCell::new(BTreeMap::new()),
            zombies: RefCell::new(HashMap::new()),
            next_pid: Cell::new(100),
            cur_chan: Cell::new(0),
            config: RefCell::new(Config {
                workdir: workdir.clone(),
                home: workdir.clone(),
                registry: "https://registry.npmjs.org".into(),
                tarball_rewrite: None,
                env,
                hostname: "openwebcontainer".into(),
                builtin_exports: HashMap::new(),
            }),
            net: RefCell::new(net::Net::default()),
            watchers: RefCell::new(Vec::new()),
            next_id: Cell::new(1),
            ttys: RefCell::new(HashMap::new()),
            sessions: RefCell::new(HashMap::new()),
        }));
        k.init_fs();
        k
    }

    fn init_fs(&self) {
        let workdir = self.0.config.borrow().workdir.clone();
        let mut vfs = self.0.vfs.borrow_mut();
        for d in [
            "/bin",
            "/usr/bin",
            "/usr/local/bin",
            "/usr/local/lib/node_modules",
            "/tmp",
            "/etc",
            "/dev",
            "/home/.npm-global/bin",
            &workdir,
        ] {
            let _ = vfs.mkdir(d, true);
        }
        let _ = vfs.write_file(
            "/etc/os-release",
            b"NAME=\"OpenWebContainer\"\nID=openwebcontainer\nPRETTY_NAME=\"OpenWebContainer (Rust/WASM)\"\n",
            WriteOpts::overwrite(),
        );
        let _ = vfs.write_file("/etc/hostname", b"openwebcontainer\n", WriteOpts::overwrite());
        for (dir, names) in [
            ("/usr/local/bin", &["node", "npm", "npx", "pnpm", "yarn", "corepack"][..]),
            ("/bin", crate::builtins::COREUTILS),
            ("/bin", crate::applets::NAMES),
        ] {
            for name in names {
                let p = format!("{}/{}", dir, name);
                let _ = vfs.write_file(&p, format!("{}{}\n", BUILTIN_MARKER, name).as_bytes(), WriteOpts::overwrite());
                let _ = vfs.chmod(&p, 0o755);
            }
        }
        for name in ["null", "zero", "stdin", "stdout", "stderr", "tty", "random", "urandom"] {
            let _ = vfs.write_file(&format!("/dev/{}", name), b"", WriteOpts::overwrite());
        }
    }

    pub fn host(&self) -> &Rc<dyn Host> {
        &self.0.host
    }

    pub fn next_id(&self) -> u32 {
        let id = self.0.next_id.get();
        self.0.next_id.set(id + 1);
        id
    }

    pub fn workdir(&self) -> String {
        self.0.config.borrow().workdir.clone()
    }

    pub fn default_env(&self) -> Env {
        self.0.config.borrow().env.clone()
    }

    pub fn vfs(&self) -> std::cell::Ref<'_, Vfs> {
        self.0.vfs.borrow()
    }

    /// Mutate the filesystem and dispatch resulting fs.watch events.
    pub fn with_vfs<R>(&self, f: impl FnOnce(&mut Vfs) -> R) -> R {
        let r = f(&mut self.0.vfs.borrow_mut());
        self.flush_watch();
        r
    }

    pub fn spawn_task(&self, fut: impl Future<Output = ()> + 'static) {
        self.0.host.spawn_local(Box::pin(fut));
    }

    /// Spawn a task that is aborted when `owner` exits.
    pub fn spawn_owned_task(&self, owner: Pid, fut: impl Future<Output = ()> + 'static) -> Option<AbortHandle> {
        let (handle, reg) = AbortHandle::new_pair();
        {
            let mut procs = self.0.procs.borrow_mut();
            let p = procs.get_mut(&owner)?;
            p.tasks.push(handle.clone());
        }
        let fut = Abortable::new(fut, reg);
        self.spawn_task(async move {
            let _ = fut.await;
        });
        Some(handle)
    }

    // -----------------------------------------------------------------------
    // fd I/O
    // -----------------------------------------------------------------------

    pub fn write_fd(&self, f: &OpenFile, data: &[u8]) -> SysResult<usize> {
        match f {
            OpenFile::PipeW(w) => w.write(data),
            OpenFile::Tty(t) => {
                t.write(data);
                Ok(data.len())
            }
            OpenFile::File(h) => {
                if !h.writable {
                    return Err(Errno::EBADF);
                }
                let n = self.with_vfs(|vfs| {
                    let off =
                        if h.append { vfs.read_ino(h.ino).map(|d| d.len() as u64).unwrap_or(0) } else { h.pos.get() };
                    let n = vfs.write_at(h.ino, off, data)?;
                    h.pos.set(off + n as u64);
                    if vfs.track_changes {
                        vfs.changes.push((h.path.clone(), ChangeKind::Change));
                    }
                    Ok::<usize, Errno>(n)
                })?;
                Ok(n)
            }
            OpenFile::Sink { host, id } => {
                host.output(*id, data);
                Ok(data.len())
            }
            OpenFile::Null => Ok(data.len()),
            OpenFile::PipeR(_) => Err(Errno::EBADF),
        }
    }

    pub async fn read_fd(&self, f: Rc<OpenFile>, max: usize) -> SysResult<Vec<u8>> {
        match &*f {
            OpenFile::PipeR(r) => Ok(r.0.read(max).await),
            OpenFile::Tty(t) => Ok(t.read(max).await),
            OpenFile::File(h) => {
                if !h.readable {
                    return Err(Errno::EBADF);
                }
                let vfs = self.0.vfs.borrow();
                let d = vfs.read_at(h.ino, h.pos.get(), max)?.to_vec();
                h.pos.set(h.pos.get() + d.len() as u64);
                Ok(d)
            }
            OpenFile::Null => Ok(Vec::new()),
            _ => Err(Errno::EBADF),
        }
    }

    /// Open a path as an [`OpenFile`] (used for shell redirections and `fs.open`).
    pub fn open_file(&self, abs: &str, flags: &str) -> SysResult<Rc<OpenFile>> {
        match abs {
            "/dev/null" => return Ok(Rc::new(OpenFile::Null)),
            "/dev/zero" | "/dev/random" | "/dev/urandom" => return Ok(Rc::new(OpenFile::Null)),
            _ => {}
        }
        let (readable, writable, opts) = parse_flags(flags)?;
        let ino = self.with_vfs(|vfs| vfs.open(abs, opts))?;
        if opts.exclusive && !opts.create {
            return Err(Errno::EINVAL);
        }
        let real = self.vfs().realpath(abs).unwrap_or_else(|_| abs.to_string());
        Ok(Rc::new(OpenFile::File(FileHandle {
            path: real,
            ino,
            pos: Cell::new(0),
            append: opts.append,
            readable,
            writable,
        })))
    }

    // -----------------------------------------------------------------------
    // Processes
    // -----------------------------------------------------------------------

    fn alloc_pid(&self) -> Pid {
        let pid = self.0.next_pid.get();
        self.0.next_pid.set(pid + 1);
        pid
    }

    fn find_on_path(&self, cmd: &str, cwd: &str, env: &Env) -> Option<String> {
        let dirs = env.get("PATH")?.split(':').filter(|d| !d.is_empty());
        dirs.map(|dir| path::join(&path::resolve(cwd, dir), cmd)).find(|p| self.vfs().is_file(p))
    }

    /// Figure out how to run `argv[0]`.
    pub fn resolve_command(&self, argv: &mut Vec<String>, cwd: &str, env: &Env) -> SysResult<Exec> {
        let cmd = argv.first().cloned().ok_or(Errno::EINVAL)?;
        let file = if cmd.contains('/') {
            let p = path::resolve(cwd, &cmd);
            if self.vfs().is_file(&p) {
                Some(p)
            } else {
                return Err(Errno::ENOENT);
            }
        } else {
            self.find_on_path(&cmd, cwd, env)
        };
        let Some(file) = file else {
            // Fallback to builtins even if PATH was customised.
            if cmd == "node" {
                return Ok(Exec::Node);
            }
            if let Some(main) = crate::builtins::lookup(&cmd) {
                return Ok(Exec::Native(main));
            }
            return Err(Errno::ENOENT);
        };
        let head: Vec<u8> = self.vfs().read_file(&file).map(|d| d[..d.len().min(256)].to_vec()).unwrap_or_default();
        let head = String::from_utf8_lossy(&head).to_string();
        let first_line = head.lines().next().unwrap_or("").trim().to_string();
        if let Some(name) = first_line.strip_prefix(BUILTIN_MARKER.trim_end()) {
            let name = name.trim();
            if name == "node" {
                return Ok(Exec::Node);
            }
            return crate::builtins::lookup(name).map(Exec::Native).ok_or(Errno::ENOENT);
        }
        let ext = path::extname(&file);
        let is_js = matches!(ext.as_str(), ".js" | ".mjs" | ".cjs");
        if let Some(interp) = first_line.strip_prefix("#!") {
            let interp = interp.trim();
            let words: Vec<&str> = interp.split_whitespace().collect();
            let prog = match words.first() {
                Some(w) if w.ends_with("/env") => {
                    words.iter().skip(1).find(|w| !w.starts_with('-')).copied().unwrap_or("")
                }
                Some(w) => w.rsplit('/').next().unwrap_or(""),
                None => "",
            };
            if prog == "node" || prog.starts_with("node") || prog == "bun" || prog == "deno" || prog == "tsx" {
                argv[0] = file;
                argv.insert(0, "node".into());
                return Ok(Exec::Node);
            }
            // Any other interpreter installed on PATH (python3, ruby, php, …), itself a script or program.
            if !matches!(prog, "" | "sh" | "bash" | "jsh" | "zsh" | "dash") {
                let args = words.iter().skip_while(|w| w.rsplit('/').next() != Some(prog)).skip(1);
                let mut script = vec![prog.to_string()];
                script.extend(args.map(|w| w.to_string()));
                script.push(file.clone());
                script.extend(argv.iter().skip(1).cloned());
                // Looked up on PATH even when the shebang has an absolute path: scripts name the
                // location other systems install the interpreter in.
                if self.find_on_path(prog, cwd, env).is_some_and(|p| p != file) {
                    let exec = self.resolve_command(&mut script, cwd, env)?;
                    *argv = script;
                    return Ok(exec);
                }
            }
            if matches!(prog, "sh" | "bash" | "jsh" | "zsh" | "dash") {
                argv[0] = file;
                argv.insert(0, "sh".into());
                return crate::builtins::lookup("sh").map(Exec::Native).ok_or(Errno::ENOENT);
            }
        }
        if is_js {
            argv[0] = file;
            argv.insert(0, "node".into());
            return Ok(Exec::Node);
        }
        // Plain text script: run with the shell (like execvp's ENOEXEC fallback).
        argv[0] = file;
        argv.insert(0, "sh".into());
        crate::builtins::lookup("sh").map(Exec::Native).ok_or(Errno::ENOEXEC)
    }

    pub fn spawn(&self, mut opts: SpawnOpts) -> SysResult<Pid> {
        let exec = self.resolve_command(&mut opts.argv, &opts.cwd, &opts.env)?;
        let pid = self.alloc_pid();
        let pgid = opts.pgid.unwrap_or(pid);
        let mut fds = BTreeMap::new();
        fds.insert(0, opts.stdin.clone());
        fds.insert(1, opts.stdout.clone());
        fds.insert(2, opts.stderr.clone());
        let exit = Rc::new(ExitCell::default());
        let kind = match exec {
            Exec::Node => ProcKind::Worker { signals: HashSet::new(), stdin_pump: None },
            Exec::Native(_) => ProcKind::Native { abort: None },
        };
        let mut env = opts.env.clone();
        env.insert("PWD".into(), opts.cwd.clone());
        let proc = Process {
            pid,
            ppid: opts.ppid,
            pgid,
            argv: opts.argv.clone(),
            cwd: opts.cwd.clone(),
            env: env.clone(),
            fds,
            next_fd: 10,
            kind,
            exit,
            tasks: Vec::new(),
            child_stdin: HashMap::new(),
            api_stdin: None,
            // Node signals an IPC channel to the child with NODE_CHANNEL_FD.
            ipc_parent: if env.contains_key("NODE_CHANNEL_FD") { Some(opts.ppid) } else { None },
            parent_chan: 0,
            started: self.0.host.now(),
        };
        self.0.procs.borrow_mut().insert(pid, proc);
        match exec {
            Exec::Node => {
                let tty = |f: &OpenFile| f.is_tty();
                let size =
                    opts.stdout.tty().or(opts.stdin.tty()).map(|t| (t.cols.get(), t.rows.get())).unwrap_or((80, 24));
                let cfg = self.0.config.borrow();
                let init = json!({
                    "pid": pid,
                    "ppid": opts.ppid,
                    "argv": opts.argv,
                    "env": env,
                    "cwd": opts.cwd,
                    "isTTY": [tty(&opts.stdin), tty(&opts.stdout), tty(&opts.stderr)],
                    "columns": size.0,
                    "rows": size.1,
                    "nodeVersion": NODE_VERSION,
                    "hostname": cfg.hostname,
                    "workdir": cfg.workdir,
                    "builtinsRegistered": !cfg.builtin_exports.is_empty(),
                });
                drop(cfg);
                self.0.host.spawn_worker(pid, init);
            }
            Exec::Native(main) => {
                let ctx = Ctx {
                    k: self.clone(),
                    pid,
                    argv: opts.argv,
                    env,
                    cwd: opts.cwd,
                    stdin: opts.stdin,
                    stdout: opts.stdout,
                    stderr: opts.stderr,
                };
                let (handle, reg) = AbortHandle::new_pair();
                if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
                    p.kind = ProcKind::Native { abort: Some(handle) };
                }
                let fut = Abortable::new(main(ctx), reg);
                let k = self.clone();
                self.spawn_task(async move {
                    if let Ok(code) = fut.await {
                        k.exit(pid, code, None);
                    }
                });
            }
        }
        Ok(pid)
    }

    pub fn exit_cell(&self, pid: Pid) -> Option<Rc<ExitCell>> {
        if let Some(p) = self.0.procs.borrow().get(&pid) {
            return Some(p.exit.clone());
        }
        self.0.zombies.borrow().get(&pid).cloned()
    }

    pub fn wait(&self, pid: Pid) -> Option<WaitExit> {
        self.exit_cell(pid).map(WaitExit)
    }

    pub fn is_alive(&self, pid: Pid) -> bool {
        self.0.procs.borrow().contains_key(&pid)
    }

    pub fn exit(&self, pid: Pid, code: i32, signal: Option<String>) {
        let Some(proc) = self.0.procs.borrow_mut().remove(&pid) else { return };
        for t in &proc.tasks {
            t.abort();
        }
        match &proc.kind {
            ProcKind::Worker { stdin_pump, .. } => {
                if let Some(p) = stdin_pump {
                    p.abort();
                }
                self.0.host.terminate_worker(pid);
            }
            ProcKind::Native { abort } => {
                if let Some(a) = abort {
                    a.abort();
                }
            }
        }
        // Release network resources & watchers.
        self.release_owned(pid, None);
        // Reparent orphans to init (pid 1, i.e. nobody).
        for p in self.0.procs.borrow_mut().values_mut() {
            if p.ppid == pid {
                p.ppid = 1;
            }
        }
        // Close IPC channels whose parent just exited: the children see `disconnect`.
        let ipc_children: Vec<Pid> = self
            .0
            .procs
            .borrow_mut()
            .values_mut()
            .filter(|p| p.ipc_parent == Some(pid))
            .map(|p| {
                p.ipc_parent = None;
                p.pid
            })
            .collect();
        for c in ipc_children {
            self.0.host.post(c, 0, json!({ "t": "ipcDisconnect" }), None);
        }
        let exit = proc.exit.clone();
        {
            let mut z = self.0.zombies.borrow_mut();
            if z.len() > 512 {
                let keep: Vec<Pid> = z.keys().copied().filter(|p| *p + 256 > pid).collect();
                z.retain(|k, _| keep.contains(k));
            }
            z.insert(pid, exit.clone());
        }
        drop(proc); // drops fds -> EOF on pipes
        exit.set(code, signal.clone());
        self.0.host.event("exit", json!({ "pid": pid, "code": code, "signal": signal }));
        // The terminal session ended (e.g. its tab was closed): hang up every process still
        // attached to that TTY, like a real terminal does, so background jobs do not leak.
        let session_tty = self.0.sessions.borrow_mut().remove(&pid);
        if let Some(tty) = session_tty {
            self.0.ttys.borrow_mut().remove(&tty.id);
            let attached: Vec<Pid> = self
                .0
                .procs
                .borrow()
                .values()
                .filter(|p| p.fds.values().any(|f| f.tty().map(|t| t.id == tty.id).unwrap_or(false)))
                .map(|p| p.pid)
                .collect();
            for p in attached {
                let _ = self.signal(p, "SIGHUP");
            }
        }
    }

    pub fn signal_number(sig: &str) -> i32 {
        match sig {
            "SIGHUP" => 1,
            "SIGINT" => 2,
            "SIGQUIT" => 3,
            "SIGKILL" => 9,
            "SIGUSR1" => 10,
            "SIGUSR2" => 12,
            "SIGPIPE" => 13,
            "SIGALRM" => 14,
            "SIGTERM" => 15,
            "SIGCHLD" => 17,
            "SIGCONT" => 18,
            "SIGSTOP" => 19,
            "SIGTSTP" => 20,
            "SIGWINCH" => 28,
            _ => 15,
        }
    }

    pub fn signal(&self, pid: Pid, sig: &str) -> SysResult<()> {
        enum Act {
            Post,
            Kill,
            Ignore,
        }
        let act = {
            let procs = self.0.procs.borrow();
            let p = procs.get(&pid).ok_or(Errno::ESRCH)?;
            match &p.kind {
                ProcKind::Worker { signals, .. } => {
                    if sig != "SIGKILL" && signals.contains(sig) {
                        Act::Post
                    } else if matches!(sig, "SIGWINCH" | "SIGCHLD" | "SIGCONT" | "SIGTSTP" | "SIGSTOP") {
                        Act::Ignore
                    } else {
                        Act::Kill
                    }
                }
                ProcKind::Native { .. } => {
                    let is_shell = p.argv.first().map(|a| a == "jsh" || a.ends_with("/jsh")).unwrap_or(false);
                    // Interactive shells survive ^C (it is meant for their foreground job).
                    if matches!(sig, "SIGWINCH" | "SIGCHLD" | "SIGCONT" | "SIGTSTP" | "SIGSTOP")
                        || (is_shell && sig == "SIGINT")
                    {
                        Act::Ignore
                    } else {
                        Act::Kill
                    }
                }
            }
        };
        match act {
            Act::Post => self.0.host.post(pid, 0, json!({ "t": "signal", "signal": sig }), None),
            Act::Kill => self.exit(pid, 128 + Self::signal_number(sig), Some(sig.to_string())),
            Act::Ignore => {}
        }
        Ok(())
    }

    /// Process group of `pid`, if it exists.
    pub fn pgid_of(&self, pid: Pid) -> Option<Pid> {
        self.0.procs.borrow().get(&pid).map(|p| p.pgid)
    }

    /// Signal a process; if it leads a process group (every API-spawned process does), signal the
    /// whole group so children such as `npm run dev` -> `node vite` stop too. Detached children
    /// (their own group) are left alone, like a terminal hangup.
    pub fn signal_tree(&self, pid: Pid, sig: &str) -> SysResult<()> {
        match self.pgid_of(pid) {
            Some(pg) if pg == pid => {
                self.signal_group(pid, sig);
                Ok(())
            }
            Some(_) => self.signal(pid, sig),
            None => Err(Errno::ESRCH),
        }
    }

    pub fn signal_group(&self, pgid: Pid, sig: &str) {
        let pids: Vec<Pid> = self.0.procs.borrow().values().filter(|p| p.pgid == pgid).map(|p| p.pid).collect();
        for pid in pids {
            let _ = self.signal(pid, sig);
        }
    }

    pub fn set_cwd(&self, pid: Pid, cwd: &str) {
        if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
            p.cwd = cwd.to_string();
        }
    }

    pub fn proc_fd(&self, pid: Pid, fd: i32) -> Option<Rc<OpenFile>> {
        self.0.procs.borrow().get(&pid).and_then(|p| p.fds.get(&fd).cloned())
    }

    pub fn list_processes(&self) -> Vec<Value> {
        self.0
            .procs
            .borrow()
            .values()
            .map(|p| json!({ "pid": p.pid, "ppid": p.ppid, "pgid": p.pgid, "argv": p.argv, "cwd": p.cwd, "kind": if p.is_worker() {"worker"} else {"native"} }))
            .collect()
    }

    // -----------------------------------------------------------------------
    // TTYs and the embedder-facing spawn API
    // -----------------------------------------------------------------------

    pub fn create_tty(&self, sink: u32, cols: u16, rows: u16) -> Rc<Tty> {
        let id = self.next_id();
        let tty = Rc::new(Tty::new(id, sink, self.0.host.clone(), cols, rows));
        self.0.ttys.borrow_mut().insert(id, tty.clone());
        tty
    }

    pub fn tty_input(&self, tty: &Rc<Tty>, data: &[u8]) {
        for action in tty.input(data) {
            match action {
                TtyAction::Signal(sig) => {
                    let fg = tty.fg_pgid.get();
                    if fg != 0 {
                        self.signal_group(fg, sig);
                    }
                }
            }
        }
    }

    pub fn tty_resize(&self, tty: &Rc<Tty>, cols: u16, rows: u16) {
        tty.cols.set(cols);
        tty.rows.set(rows);
        let pids: Vec<Pid> = self
            .0
            .procs
            .borrow()
            .values()
            .filter(|p| p.is_worker() && p.fds.values().any(|f| f.tty().map(|t| t.id == tty.id).unwrap_or(false)))
            .map(|p| p.pid)
            .collect();
        for pid in pids {
            self.0.host.post(pid, 0, json!({ "t": "resize", "columns": cols, "rows": rows }), None);
            let _ = self.signal(pid, "SIGWINCH");
        }
    }

    /// Spawn a process on behalf of the embedder (`WebContainer.spawn`).
    /// `terminal`: Some((cols, rows)) attaches a fresh TTY; output goes to `sink`.
    pub fn api_spawn(
        &self,
        command: &str,
        args: Vec<String>,
        cwd: Option<String>,
        env: Option<Env>,
        terminal: Option<(u16, u16)>,
        sink: u32,
    ) -> SysResult<Pid> {
        let mut full_env = self.default_env();
        if let Some(e) = env {
            full_env.extend(e);
        }
        let workdir = self.workdir();
        let cwd = cwd.map(|c| path::resolve(&workdir, &c)).unwrap_or(workdir);
        let mut argv = vec![command.to_string()];
        argv.extend(args);
        let host = self.0.host.clone();
        let (stdin, stdout, stderr, api_stdin, tty) = match terminal {
            Some((cols, rows)) => {
                let tty = self.create_tty(sink, cols, rows);
                let f = Rc::new(OpenFile::Tty(tty.clone()));
                (f.clone(), f.clone(), f, None, Some(tty))
            }
            None => {
                let (r, w) = Pipe::new();
                let out = Rc::new(OpenFile::Sink { host: host.clone(), id: sink });
                let w = Rc::new(OpenFile::PipeW(w));
                (Rc::new(OpenFile::PipeR(r)), out.clone(), out, Some(w), None)
            }
        };
        let pid = self.spawn(SpawnOpts { argv, cwd, env: full_env, stdin, stdout, stderr, ppid: 1, pgid: None })?;
        if let Some(t) = &tty {
            t.fg_pgid.set(pid);
            self.0.sessions.borrow_mut().insert(pid, t.clone());
        }
        if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
            p.api_stdin = api_stdin;
        }
        Ok(pid)
    }

    pub fn api_input(&self, pid: Pid, data: &[u8]) {
        let (tty, stdin) = {
            let procs = self.0.procs.borrow();
            let Some(p) = procs.get(&pid) else { return };
            (p.fds.get(&0).and_then(|f| f.tty().cloned()), p.api_stdin.clone())
        };
        if let Some(t) = tty {
            self.tty_input(&t, data);
        } else if let Some(s) = stdin {
            let _ = self.write_fd(&s, data);
        }
    }

    pub fn api_close_input(&self, pid: Pid) {
        if let Some(p) = self.0.procs.borrow_mut().get_mut(&pid) {
            p.api_stdin = None;
        }
    }

    pub fn api_resize(&self, pid: Pid, cols: u16, rows: u16) {
        let tty = self.proc_fd(pid, 0).and_then(|f| f.tty().cloned());
        if let Some(t) = tty {
            self.tty_resize(&t, cols, rows);
        }
    }

    /// Release the listeners, sockets and fs watchers of `pid` (of its thread `chan` only, if given).
    fn release_owned(&self, pid: Pid, chan: Option<Chan>) {
        let (closed_ports, _) = self.0.net.borrow_mut().release(pid, chan);
        for port in closed_ports {
            self.0.host.event("port", json!({ "port": port, "type": "close" }));
        }
        self.net_close_all(pid, chan);
        self.0
            .watchers
            .borrow_mut()
            .retain(|w| !matches!(w.owner, Some((p, c)) if p == pid && chan.is_none_or(|x| x == c)));
    }

    /// A worker_threads thread of `pid` ended (the process lives on).
    pub fn thread_exited(&self, pid: Pid, chan: Chan) {
        if chan != 0 {
            self.release_owned(pid, Some(chan));
        }
    }

    /// The thread of `pid`'s parent that receives its child_process events.
    pub(crate) fn parent_chan(&self, pid: Pid) -> Chan {
        self.0.procs.borrow().get(&pid).map(|p| p.parent_chan).unwrap_or(0)
    }

    // -----------------------------------------------------------------------
    // fs.watch
    // -----------------------------------------------------------------------

    pub fn add_watcher(&self, owner: Option<Pid>, p: &str, recursive: bool) -> SysResult<u32> {
        let real = self.vfs().realpath(p)?;
        let is_dir = self.vfs().is_dir(&real);
        let id = self.next_id();
        let owner = owner.map(|pid| (pid, self.0.cur_chan.get()));
        self.0.watchers.borrow_mut().push(Watcher { id, owner, path: real, recursive, is_dir });
        self.0.vfs.borrow_mut().track_changes = true;
        Ok(id)
    }

    pub fn remove_watcher(&self, id: u32) {
        let mut w = self.0.watchers.borrow_mut();
        w.retain(|x| x.id != id);
        if w.is_empty() {
            let mut vfs = self.0.vfs.borrow_mut();
            vfs.track_changes = false;
            vfs.changes.clear();
        }
    }

    pub fn flush_watch(&self) {
        let changes = {
            let Ok(mut vfs) = self.0.vfs.try_borrow_mut() else { return };
            if vfs.changes.is_empty() {
                return;
            }
            std::mem::take(&mut vfs.changes)
        };
        let mut seen = HashSet::new();
        // (owner thread, watcher id, event, filename)
        type Delivery = (Option<(Pid, Chan)>, u32, &'static str, String);
        let mut deliveries: Vec<Delivery> = Vec::new();
        {
            let watchers = self.0.watchers.borrow();
            for (p, kind) in &changes {
                let ev = match kind {
                    ChangeKind::Rename => "rename",
                    ChangeKind::Change => "change",
                };
                for w in watchers.iter() {
                    let rel = if *p == w.path || (w.is_dir && path::dirname(p) == w.path) {
                        Some(path::basename(p))
                    } else if w.is_dir && w.recursive && p.starts_with(&format!("{}/", w.path.trim_end_matches('/'))) {
                        Some(path::relative(&w.path, p))
                    } else {
                        None
                    };
                    if let Some(rel) = rel {
                        if seen.insert((w.id, ev, rel.clone())) {
                            deliveries.push((w.owner, w.id, ev, rel));
                        }
                    }
                }
            }
        }
        for (owner, id, ev, rel) in deliveries {
            match owner {
                Some((pid, chan)) => {
                    self.0.host.post(pid, chan, json!({ "t": "watch", "id": id, "event": ev, "filename": rel }), None)
                }
                None => self.0.host.event("watch", json!({ "id": id, "event": ev, "filename": rel })),
            }
        }
    }

    pub fn file_type(&self, p: &str) -> Option<FileType> {
        self.vfs().file_type(p)
    }
}

/// Parse Node-style open flags (`r`, `r+`, `w`, `wx`, `a`, ...) or numeric strings.
pub fn parse_flags(flags: &str) -> SysResult<(bool, bool, WriteOpts)> {
    if let Ok(n) = flags.parse::<u32>() {
        let acc = n & 3;
        let opts =
            WriteOpts { create: n & 64 != 0, exclusive: n & 128 != 0, truncate: n & 512 != 0, append: n & 1024 != 0 };
        return Ok((acc == 0 || acc == 2, acc == 1 || acc == 2, opts));
    }
    let f = flags.replace('s', "");
    let o = |create, truncate, append, exclusive| WriteOpts { create, truncate, append, exclusive };
    Ok(match f.as_str() {
        "r" => (true, false, o(false, false, false, false)),
        "r+" => (true, true, o(false, false, false, false)),
        "w" => (false, true, o(true, true, false, false)),
        "wx" | "xw" => (false, true, o(true, true, false, true)),
        "w+" => (true, true, o(true, true, false, false)),
        "wx+" | "xw+" => (true, true, o(true, true, false, true)),
        "a" => (false, true, o(true, false, true, false)),
        "ax" | "xa" => (false, true, o(true, false, true, true)),
        "a+" => (true, true, o(true, false, true, false)),
        "ax+" | "xa+" => (true, true, o(true, false, true, true)),
        _ => return Err(Errno::EINVAL),
    })
}
