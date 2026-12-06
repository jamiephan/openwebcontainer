//! `jsh` — the OpenWebContainer shell.
//!
//! A native (Rust) process implementing a practical subset of POSIX `sh`: pipelines, lists,
//! redirections, quoting, parameter/command/arithmetic expansion, globbing, `if`/`while`/
//! `for`/`case`, functions, plus an interactive line editor with history and completion.
//! External commands are spawned through the kernel (Node.js workers, npm, coreutils).

pub mod editor;
pub mod parse;

use crate::errno::Errno;
use crate::kernel::io::{OpenFile, Pipe, Tty};
use crate::kernel::{Ctx, Env, Kernel, Pid, SpawnOpts};
use crate::path;
use crate::vfs::{glob_match, FileType};
use futures::future::LocalBoxFuture;
use parse::{AndOrOp, Command, List, Part, Pipeline, Redir, RedirKind, Simple, Word};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;

#[derive(Clone)]
pub struct Io {
    pub fds: [Rc<OpenFile>; 3],
}

impl Io {
    fn out(&self, k: &Kernel, s: &str) {
        let _ = k.write_fd(&self.fds[1], s.as_bytes());
    }
    fn err(&self, k: &Kernel, s: &str) {
        let _ = k.write_fd(&self.fds[2], s.as_bytes());
    }
}

pub struct Shell {
    pub k: Kernel,
    pub pid: Pid,
    pub pgid: Pid,
    pub vars: RefCell<BTreeMap<String, String>>,
    pub exported: RefCell<HashSet<String>>,
    pub cwd: RefCell<String>,
    pub status: Cell<i32>,
    pub args: RefCell<Vec<String>>,
    pub funcs: RefCell<HashMap<String, Rc<Command>>>,
    pub aliases: RefCell<HashMap<String, String>>,
    pub tty: Option<Rc<Tty>>,
    pub interactive: bool,
    /// Job control: this shell (or a fork of it) owns the TTY's foreground process group.
    /// Only interactive shells do it, like POSIX shells; a script shell (`sh -c`, npm scripts)
    /// sharing the TTY must leave the foreground group alone or ^C would miss its children.
    pub job_control: bool,
    pub exit: Cell<Option<i32>>,
    pub brk: Cell<u32>,
    pub cont: Cell<u32>,
    pub ret: Cell<bool>,
    pub errexit: Cell<bool>,
    pub history: RefCell<Vec<String>>,
    pub jobs: RefCell<Vec<(Pid, String)>>,
    pub last_bg: Cell<Pid>,
}

/// Returns `Pending` once (re-waking itself) so other ready tasks can run.
struct YieldNow(bool);
impl std::future::Future for YieldNow {
    type Output = ();
    fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
        if self.0 {
            return std::task::Poll::Ready(());
        }
        self.0 = true;
        cx.waker().wake_by_ref();
        std::task::Poll::Pending
    }
}

struct JobCtx {
    pgid: Cell<Option<Pid>>,
    foreground: bool,
}

type ShFut = LocalBoxFuture<'static, i32>;

impl Shell {
    pub fn new(ctx: &Ctx, interactive: bool) -> Rc<Shell> {
        let mut vars = BTreeMap::new();
        let mut exported = HashSet::new();
        for (k, v) in &ctx.env {
            vars.insert(k.clone(), v.clone());
            exported.insert(k.clone());
        }
        vars.entry("PS1".into()).or_insert_with(String::new);
        vars.insert("IFS".into(), " \t\n".into());
        vars.insert("PWD".into(), ctx.cwd.clone());
        exported.insert("PWD".into());
        let pgid = ctx.k.0.procs.borrow().get(&ctx.pid).map(|p| p.pgid).unwrap_or(ctx.pid);
        Rc::new(Shell {
            k: ctx.k.clone(),
            pid: ctx.pid,
            pgid,
            vars: RefCell::new(vars),
            exported: RefCell::new(exported),
            cwd: RefCell::new(ctx.cwd.clone()),
            status: Cell::new(0),
            args: RefCell::new(vec!["jsh".into()]),
            funcs: RefCell::new(HashMap::new()),
            aliases: RefCell::new(HashMap::new()),
            tty: ctx.stdin.tty().cloned(),
            interactive,
            job_control: interactive,
            exit: Cell::new(None),
            brk: Cell::new(0),
            cont: Cell::new(0),
            ret: Cell::new(false),
            errexit: Cell::new(false),
            history: RefCell::new(Vec::new()),
            jobs: RefCell::new(Vec::new()),
            last_bg: Cell::new(0),
        })
    }

    fn fork(self: &Rc<Self>) -> Rc<Shell> {
        Rc::new(Shell {
            k: self.k.clone(),
            pid: self.pid,
            pgid: self.pgid,
            vars: RefCell::new(self.vars.borrow().clone()),
            exported: RefCell::new(self.exported.borrow().clone()),
            cwd: RefCell::new(self.cwd.borrow().clone()),
            status: Cell::new(self.status.get()),
            args: RefCell::new(self.args.borrow().clone()),
            funcs: RefCell::new(self.funcs.borrow().clone()),
            aliases: RefCell::new(self.aliases.borrow().clone()),
            tty: self.tty.clone(),
            interactive: false,
            job_control: self.job_control,
            exit: Cell::new(None),
            brk: Cell::new(0),
            cont: Cell::new(0),
            ret: Cell::new(false),
            errexit: Cell::new(self.errexit.get()),
            history: RefCell::new(Vec::new()),
            jobs: RefCell::new(Vec::new()),
            last_bg: Cell::new(0),
        })
    }

    pub fn get_var(&self, name: &str) -> Option<String> {
        match name {
            "?" => Some(self.status.get().to_string()),
            "$" => Some(self.pid.to_string()),
            "!" => Some(self.last_bg.get().to_string()),
            "#" => Some((self.args.borrow().len().saturating_sub(1)).to_string()),
            "@" | "*" => Some(self.args.borrow().iter().skip(1).cloned().collect::<Vec<_>>().join(" ")),
            "0" => self.args.borrow().first().cloned(),
            "RANDOM" => Some(((self.k.host().now() as u64 * 1103515245 + 12345) % 32768).to_string()),
            "PWD" => Some(self.cwd.borrow().clone()),
            n if n.chars().all(|c| c.is_ascii_digit()) => {
                let i: usize = n.parse().unwrap_or(0);
                self.args.borrow().get(i).cloned()
            }
            n => self.vars.borrow().get(n).cloned(),
        }
    }

    pub fn set_var(&self, name: &str, value: &str) {
        self.vars.borrow_mut().insert(name.to_string(), value.to_string());
    }

    pub fn env(&self) -> Env {
        let vars = self.vars.borrow();
        let exported = self.exported.borrow();
        let mut env: Env =
            vars.iter().filter(|(k, _)| exported.contains(*k)).map(|(k, v)| (k.clone(), v.clone())).collect();
        env.insert("PWD".into(), self.cwd.borrow().clone());
        env
    }

    fn home(&self) -> String {
        self.get_var("HOME").unwrap_or_else(|| "/".into())
    }

    pub fn prompt(&self) -> String {
        let cwd = self.cwd.borrow().clone();
        let shown = path::tildify(&cwd, &self.home());
        let arrow = if self.status.get() == 0 { "\x1b[35m❯\x1b[0m" } else { "\x1b[31m❯\x1b[0m" };
        format!("\x1b[1;36m{}\x1b[0m {} ", shown, arrow)
    }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

pub fn exec_list(sh: Rc<Shell>, list: List, io: Io) -> ShFut {
    Box::pin(async move {
        let mut status = sh.status.get();
        for (ao, bg) in list.items {
            if sh.exit.get().is_some() || sh.brk.get() > 0 || sh.cont.get() > 0 || sh.ret.get() {
                break;
            }
            if bg {
                let sh2 = sh.fork();
                let io2 = io.clone();
                let job = JobCtx { pgid: Cell::new(None), foreground: false };
                let job = Rc::new(job);
                let j2 = job.clone();
                let fut = exec_and_or(sh2, ao, io2, j2);
                let done = Rc::new(Cell::new(false));
                let d2 = done.clone();
                sh.k.spawn_task(async move {
                    let _ = fut.await;
                    d2.set(true);
                });
                // The task only runs once we yield: let it reach its first spawn (which
                // assigns the job's process group) so the job can be recorded and announced.
                for _ in 0..64 {
                    if job.pgid.get().is_some() || done.get() {
                        break;
                    }
                    YieldNow(false).await;
                }
                if let Some(pg) = job.pgid.get() {
                    sh.last_bg.set(pg);
                    sh.jobs.borrow_mut().push((pg, String::new()));
                    if sh.interactive {
                        io.err(&sh.k, &format!("[{}] {}\n", sh.jobs.borrow().len(), pg));
                    }
                }
                status = 0;
            } else {
                let job = Rc::new(JobCtx { pgid: Cell::new(None), foreground: true });
                status = exec_and_or(sh.clone(), ao, io.clone(), job).await;
            }
            sh.status.set(status);
            if sh.errexit.get() && status != 0 && sh.exit.get().is_none() {
                sh.exit.set(Some(status));
            }
        }
        status
    })
}

fn exec_and_or(sh: Rc<Shell>, ao: parse::AndOr, io: Io, job: Rc<JobCtx>) -> ShFut {
    Box::pin(async move {
        let mut status = exec_pipeline(sh.clone(), ao.first, io.clone(), job.clone()).await;
        for (op, pl) in ao.rest {
            if sh.exit.get().is_some() {
                break;
            }
            let run = match op {
                AndOrOp::And => status == 0,
                AndOrOp::Or => status != 0,
            };
            if run {
                let job = Rc::new(JobCtx { pgid: Cell::new(None), foreground: job.foreground });
                status = exec_pipeline(sh.clone(), pl, io.clone(), job).await;
            }
            sh.status.set(status);
        }
        status
    })
}

fn exec_pipeline(sh: Rc<Shell>, pl: Pipeline, io: Io, job: Rc<JobCtx>) -> ShFut {
    Box::pin(async move {
        let n = pl.cmds.len();
        let status = if n == 1 {
            let cmd = pl.cmds.into_iter().next().unwrap();
            exec_command(sh.clone(), cmd, io, job.clone(), false).await
        } else {
            let mut futs = Vec::new();
            let mut prev_read: Option<Rc<OpenFile>> = None;
            for (i, cmd) in pl.cmds.into_iter().enumerate() {
                let mut stage_io = io.clone();
                if let Some(r) = prev_read.take() {
                    stage_io.fds[0] = r;
                }
                if i + 1 < n {
                    let (r, w) = Pipe::new();
                    stage_io.fds[1] = Rc::new(OpenFile::PipeW(w));
                    prev_read = Some(Rc::new(OpenFile::PipeR(r)));
                }
                let stage_sh = sh.fork();
                futs.push(exec_command(stage_sh, cmd, stage_io, job.clone(), true));
            }
            let results = futures::future::join_all(futs).await;
            *results.last().unwrap_or(&0)
        };
        if job.foreground && sh.job_control {
            if let Some(t) = &sh.tty {
                t.fg_pgid.set(sh.pgid);
            }
        }
        if pl.negate {
            (status == 0) as i32
        } else {
            status
        }
    })
}

fn exec_command(sh: Rc<Shell>, cmd: Command, io: Io, job: Rc<JobCtx>, in_pipeline: bool) -> ShFut {
    Box::pin(async move {
        if sh.exit.get().is_some() {
            return sh.exit.get().unwrap();
        }
        match cmd {
            Command::Simple(s) => exec_simple(sh, s, io, job, in_pipeline).await,
            Command::Subshell(list, redirs) => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                let sub = sh.fork();
                exec_list(sub, (*list).clone(), io).await
            }
            Command::Group(list, redirs) => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                exec_list(sh, (*list).clone(), io).await
            }
            Command::If { branches, else_, redirs } => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                for (cond, body) in branches {
                    let errexit = sh.errexit.replace(false);
                    let c = exec_list(sh.clone(), cond, io.clone()).await;
                    sh.errexit.set(errexit);
                    if c == 0 {
                        return exec_list(sh.clone(), body, io).await;
                    }
                }
                match else_ {
                    Some(e) => exec_list(sh, e, io).await,
                    None => 0,
                }
            }
            Command::While { cond, body, until, redirs } => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                let mut status = 0;
                let mut iterations = 0u64;
                loop {
                    let errexit = sh.errexit.replace(false);
                    let c = exec_list(sh.clone(), cond.clone(), io.clone()).await;
                    sh.errexit.set(errexit);
                    if (c == 0) == until || sh.exit.get().is_some() {
                        break;
                    }
                    status = exec_list(sh.clone(), body.clone(), io.clone()).await;
                    if sh.brk.get() > 0 {
                        sh.brk.set(sh.brk.get() - 1);
                        break;
                    }
                    if sh.cont.get() > 0 {
                        sh.cont.set(sh.cont.get() - 1);
                    }
                    if sh.ret.get() {
                        break;
                    }
                    iterations += 1;
                    if iterations.is_multiple_of(256) {
                        sh.k.host().sleep(0.0).await; // yield to the event loop
                    }
                }
                status
            }
            Command::For { var, items, body, redirs } => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                let values = match items {
                    Some(ws) => match expand_words(&sh, &ws, &io).await {
                        Ok(v) => v,
                        Err(e) => {
                            io.err(&sh.k, &format!("jsh: {}\n", e));
                            return 1;
                        }
                    },
                    None => sh.args.borrow().iter().skip(1).cloned().collect(),
                };
                let mut status = 0;
                for v in values {
                    sh.set_var(&var, &v);
                    status = exec_list(sh.clone(), body.clone(), io.clone()).await;
                    if sh.brk.get() > 0 {
                        sh.brk.set(sh.brk.get() - 1);
                        break;
                    }
                    if sh.cont.get() > 0 {
                        sh.cont.set(sh.cont.get() - 1);
                    }
                    if sh.exit.get().is_some() || sh.ret.get() {
                        break;
                    }
                }
                status
            }
            Command::Case { word, arms, redirs } => {
                let io = match apply_redirs(&sh, &redirs, io.clone()).await {
                    Ok(io) => io,
                    Err(e) => {
                        io.err(&sh.k, &format!("jsh: {}\n", e));
                        return 1;
                    }
                };
                let value = expand_single(&sh, &word, &io).await.unwrap_or_default();
                for (pats, body) in arms {
                    for p in pats {
                        let pat = expand_pattern(&sh, &p, &io).await;
                        if pat_match(&pat, &value) {
                            return exec_list(sh.clone(), body, io).await;
                        }
                    }
                }
                0
            }
            Command::Func { name, body } => {
                sh.funcs.borrow_mut().insert(name, body);
                0
            }
        }
    })
}

async fn exec_simple(sh: Rc<Shell>, s: Simple, io: Io, job: Rc<JobCtx>, in_pipeline: bool) -> i32 {
    let mut argv = match expand_words(&sh, &s.words, &io).await {
        Ok(a) => a,
        Err(e) => {
            io.err(&sh.k, &format!("jsh: {}\n", e));
            return 1;
        }
    };
    // Aliases
    if let Some(first) = argv.first() {
        if let Some(a) = sh.aliases.borrow().get(first).cloned() {
            let mut rep: Vec<String> = a.split_whitespace().map(String::from).collect();
            rep.extend(argv.drain(1..));
            argv = rep;
        }
    }
    let mut assigns = Vec::new();
    for (name, w) in &s.assigns {
        let v = expand_single(&sh, w, &io).await.unwrap_or_default();
        assigns.push((name.clone(), v));
    }
    if argv.is_empty() {
        for (n, v) in assigns {
            sh.set_var(&n, &v);
        }
        if !s.redirs.is_empty() {
            if let Err(e) = apply_redirs(&sh, &s.redirs, io.clone()).await {
                io.err(&sh.k, &format!("jsh: {}\n", e));
                return 1;
            }
        }
        return 0;
    }
    let io = match apply_redirs(&sh, &s.redirs, io.clone()).await {
        Ok(io) => io,
        Err(e) => {
            io.err(&sh.k, &format!("jsh: {}\n", e));
            return 1;
        }
    };
    // Shell functions
    let func = sh.funcs.borrow().get(&argv[0]).cloned();
    if let Some(body) = func {
        let saved: Vec<String> = sh.args.borrow().clone();
        let mut new_args = vec![saved.first().cloned().unwrap_or_default()];
        new_args.extend(argv[1..].iter().cloned());
        *sh.args.borrow_mut() = new_args;
        let status = exec_command(sh.clone(), (*body).clone(), io, job, in_pipeline).await;
        *sh.args.borrow_mut() = saved;
        sh.ret.set(false);
        return status;
    }
    if let Some(status) = run_shell_builtin(&sh, &argv, &assigns, &io, &job).await {
        return status;
    }
    // External command
    let mut env = sh.env();
    for (n, v) in assigns {
        env.insert(n, v);
    }
    let cwd = sh.cwd.borrow().clone();
    let opts = SpawnOpts {
        argv: argv.clone(),
        cwd,
        env,
        stdin: io.fds[0].clone(),
        stdout: io.fds[1].clone(),
        stderr: io.fds[2].clone(),
        ppid: sh.pid,
        // Job control (a process group per job) only in interactive shells, like POSIX shells;
        // scripts (`sh -c`, npm scripts) keep children in the shell's group so killing the
        // group stops everything they started.
        pgid: if sh.job_control { job.pgid.get() } else { Some(sh.k.pgid_of(sh.pid).unwrap_or(sh.pid)) },
    };
    // Make sure the TTY is in cooked mode for the child.
    if let Some(t) = &sh.tty {
        t.set_raw(false);
    }
    let pid = match sh.k.spawn(opts) {
        Ok(pid) => pid,
        Err(Errno::ENOENT) => {
            io.err(&sh.k, &format!("jsh: command not found: {}\n", argv[0]));
            return 127;
        }
        Err(e) => {
            io.err(&sh.k, &format!("jsh: {}: {}\n", argv[0], e.description()));
            return 126;
        }
    };
    if job.pgid.get().is_none() {
        job.pgid.set(Some(pid));
    }
    if job.foreground && sh.job_control {
        if let Some(t) = &sh.tty {
            t.fg_pgid.set(job.pgid.get().unwrap_or(pid));
        }
    }
    drop(io);
    let Some(wait) = sh.k.wait(pid) else { return 1 };
    let _ = in_pipeline;
    wait.await
}

/// Builtins that must run inside the shell process. Returns None if `argv[0]` isn't one.
async fn run_shell_builtin(
    sh: &Rc<Shell>,
    argv: &[String],
    assigns: &[(String, String)],
    io: &Io,
    job: &Rc<JobCtx>,
) -> Option<i32> {
    let k = &sh.k;
    let name = argv[0].as_str();
    let args = &argv[1..];
    let status = match name {
        "cd" => {
            let target = match args.first().map(|s| s.as_str()) {
                None | Some("~") => sh.home(),
                Some("-") => sh.get_var("OLDPWD").unwrap_or_else(|| sh.cwd.borrow().clone()),
                Some(p) => {
                    if let Some(rest) = p.strip_prefix("~/") {
                        path::join(&sh.home(), rest)
                    } else {
                        path::resolve(&sh.cwd.borrow(), p)
                    }
                }
            };
            let real = k.vfs().realpath(&target);
            match real {
                Ok(r) if k.vfs().is_dir(&r) => {
                    let old = sh.cwd.borrow().clone();
                    sh.set_var("OLDPWD", &old);
                    sh.exported.borrow_mut().insert("OLDPWD".into());
                    // Keep the logical path (don't resolve symlinks for display)
                    *sh.cwd.borrow_mut() = path::normalize(&target);
                    sh.set_var("PWD", &path::normalize(&target));
                    k.set_cwd(sh.pid, &r);
                    if args.first().map(|s| s == "-").unwrap_or(false) {
                        io.out(k, &format!("{}\n", target));
                    }
                    0
                }
                Ok(_) => {
                    io.err(k, &format!("cd: not a directory: {}\n", args.first().cloned().unwrap_or_default()));
                    1
                }
                Err(_) => {
                    io.err(
                        k,
                        &format!("cd: no such file or directory: {}\n", args.first().cloned().unwrap_or_default()),
                    );
                    1
                }
            }
        }
        "pwd" => {
            io.out(k, &format!("{}\n", sh.cwd.borrow()));
            0
        }
        "echo" => {
            let mut newline = true;
            let mut escapes = false;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "-n" => newline = false,
                    "-e" => escapes = true,
                    "-E" => escapes = false,
                    "-ne" | "-en" => {
                        newline = false;
                        escapes = true
                    }
                    _ => break,
                }
                i += 1;
            }
            let mut s = args[i..].join(" ");
            if escapes {
                s = unescape(&s);
            }
            if newline {
                s.push('\n');
            }
            io.out(k, &s);
            0
        }
        "printf" => {
            if args.is_empty() {
                io.err(k, "printf: usage: printf format [arguments]\n");
                2
            } else {
                io.out(k, &printf(&args[0], &args[1..]));
                0
            }
        }
        "export" => {
            if args.is_empty() || args[0] == "-p" {
                for (k2, v) in sh.env() {
                    io.out(k, &format!("export {}={}\n", k2, shell_quote(&v)));
                }
            }
            for a in args.iter().filter(|a| !a.starts_with('-')) {
                if let Some((n, v)) = a.split_once('=') {
                    sh.set_var(n, v);
                    sh.exported.borrow_mut().insert(n.to_string());
                } else {
                    sh.exported.borrow_mut().insert(a.clone());
                }
            }
            0
        }
        "unset" => {
            for a in args.iter().filter(|a| !a.starts_with('-')) {
                sh.vars.borrow_mut().remove(a);
                sh.exported.borrow_mut().remove(a);
                sh.funcs.borrow_mut().remove(a);
            }
            0
        }
        "set" => {
            if args.is_empty() {
                for (n, v) in sh.vars.borrow().iter() {
                    io.out(k, &format!("{}={}\n", n, shell_quote(v)));
                }
            }
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "-e" => sh.errexit.set(true),
                    "+e" => sh.errexit.set(false),
                    "-o" | "+o" => i += 1,
                    "--" => {
                        let mut a = vec![sh.args.borrow()[0].clone()];
                        a.extend(args[i + 1..].iter().cloned());
                        *sh.args.borrow_mut() = a;
                        break;
                    }
                    s if s.starts_with('-') || s.starts_with('+') => {}
                    _ => {
                        let mut a = vec![sh.args.borrow()[0].clone()];
                        a.extend(args[i..].iter().cloned());
                        *sh.args.borrow_mut() = a;
                        break;
                    }
                }
                i += 1;
            }
            0
        }
        "shift" => {
            let n: usize = args.first().and_then(|a| a.parse().ok()).unwrap_or(1);
            let mut a = sh.args.borrow_mut();
            if a.len() > n {
                a.drain(1..=n);
                0
            } else {
                1
            }
        }
        "exit" => {
            let code = args.first().and_then(|a| a.parse().ok()).unwrap_or(sh.status.get());
            sh.exit.set(Some(code));
            code
        }
        "return" => {
            sh.ret.set(true);
            args.first().and_then(|a| a.parse().ok()).unwrap_or(sh.status.get())
        }
        "break" => {
            sh.brk.set(args.first().and_then(|a| a.parse().ok()).unwrap_or(1));
            0
        }
        "continue" => {
            sh.cont.set(args.first().and_then(|a| a.parse().ok()).unwrap_or(1));
            0
        }
        "true" | ":" => 0,
        "false" => 1,
        "source" | "." => {
            let Some(file) = args.first() else {
                io.err(k, "source: filename argument required\n");
                return Some(2);
            };
            let p = path::resolve(&sh.cwd.borrow(), file);
            let src = match k.vfs().read_to_string(&p) {
                Ok(s) => s,
                Err(_) => {
                    io.err(k, &format!("source: no such file or directory: {}\n", file));
                    return Some(1);
                }
            };
            run_script(sh.clone(), &src, io.clone()).await
        }
        "eval" => {
            let src = args.join(" ");
            run_script(sh.clone(), &src, io.clone()).await
        }
        "exec" => {
            if args.is_empty() {
                return Some(0);
            }
            let s = Simple {
                assigns: vec![],
                words: args.iter().map(|a| vec![Part::Quoted(a.clone())]).collect(),
                redirs: vec![],
            };
            let status = Box::pin(exec_simple(sh.clone(), s, io.clone(), job.clone(), false)).await;
            sh.exit.set(Some(status));
            status
        }
        "read" => {
            let mut names: Vec<String> = Vec::new();
            let mut prompt = None;
            let mut raw = false;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "-p" => {
                        prompt = args.get(i + 1).cloned();
                        i += 1;
                    }
                    "-r" => raw = true,
                    s => names.push(s.to_string()),
                }
                i += 1;
            }
            if let Some(p) = prompt {
                io.err(k, &p);
            }
            let mut line = Vec::new();
            let mut eof = false;
            loop {
                let b = k.read_fd(io.fds[0].clone(), 1).await.unwrap_or_default();
                if b.is_empty() {
                    eof = true;
                    break;
                }
                if b[0] == b'\n' {
                    break;
                }
                line.push(b[0]);
            }
            let mut text = String::from_utf8_lossy(&line).to_string();
            if !raw {
                text = text.replace("\\\n", "");
            }
            if names.is_empty() {
                names.push("REPLY".into());
            }
            let mut fields: Vec<&str> = text.split_whitespace().collect();
            for (idx, n) in names.iter().enumerate() {
                let v = if idx + 1 == names.len() {
                    let rest = fields.split_off(0);
                    rest.join(" ")
                } else if !fields.is_empty() {
                    fields.remove(0).to_string()
                } else {
                    String::new()
                };
                sh.set_var(n, &v);
            }
            if eof && line.is_empty() {
                1
            } else {
                0
            }
        }
        "alias" => {
            if args.is_empty() {
                for (n, v) in sh.aliases.borrow().iter() {
                    io.out(k, &format!("alias {}='{}'\n", n, v));
                }
            }
            for a in args {
                if let Some((n, v)) = a.split_once('=') {
                    sh.aliases.borrow_mut().insert(n.into(), v.into());
                } else if let Some(v) = sh.aliases.borrow().get(a) {
                    io.out(k, &format!("alias {}='{}'\n", a, v));
                }
            }
            0
        }
        "unalias" => {
            for a in args {
                sh.aliases.borrow_mut().remove(a);
            }
            0
        }
        "history" => {
            for (i, h) in sh.history.borrow().iter().enumerate() {
                io.out(k, &format!("{:>5}  {}\n", i + 1, h));
            }
            0
        }
        "type" | "command" if name == "type" || args.first().map(|a| a == "-v").unwrap_or(false) => {
            let mut status = 0;
            for a in args.iter().filter(|a| !a.starts_with('-')) {
                if sh.funcs.borrow().contains_key(a) {
                    io.out(k, &format!("{} is a shell function\n", a));
                } else if is_shell_builtin(a) {
                    if name == "type" {
                        io.out(k, &format!("{} is a shell builtin\n", a));
                    } else {
                        io.out(k, &format!("{}\n", a));
                    }
                } else if let Some(p) = which(sh, a) {
                    if name == "type" {
                        io.out(k, &format!("{} is {}\n", a, p));
                    } else {
                        io.out(k, &format!("{}\n", p));
                    }
                } else {
                    if name == "type" {
                        io.err(k, &format!("type: {}: not found\n", a));
                    }
                    status = 1;
                }
            }
            status
        }
        "command" => {
            // `command cmd args` bypasses functions
            if args.is_empty() {
                return Some(0);
            }
            let s = Simple {
                assigns: vec![],
                words: args.iter().map(|a| vec![Part::Quoted(a.clone())]).collect(),
                redirs: vec![],
            };
            let saved = std::mem::take(&mut *sh.funcs.borrow_mut());
            let st = Box::pin(exec_simple(sh.clone(), s, io.clone(), job.clone(), false)).await;
            *sh.funcs.borrow_mut() = saved;
            st
        }
        "test" | "[" => {
            let mut a: Vec<String> = args.to_vec();
            if name == "[" {
                if a.last().map(|s| s.as_str()) != Some("]") {
                    io.err(k, "[: missing `]'\n");
                    return Some(2);
                }
                a.pop();
            }
            if eval_test(sh, &a) {
                0
            } else {
                1
            }
        }
        "jobs" => {
            for (i, (pid, _)) in sh.jobs.borrow().iter().enumerate() {
                let state = if k.is_alive(*pid) { "running" } else { "done" };
                io.out(k, &format!("[{}]  {} {}\n", i + 1, state, pid));
            }
            0
        }
        "wait" => {
            let pids: Vec<Pid> = if args.is_empty() {
                sh.jobs.borrow().iter().map(|(p, _)| *p).collect()
            } else {
                args.iter().filter_map(|a| a.parse().ok()).collect()
            };
            let mut status = 0;
            for p in pids {
                if let Some(w) = k.wait(p) {
                    status = w.await;
                }
            }
            sh.jobs.borrow_mut().retain(|(p, _)| k.is_alive(*p));
            status
        }
        "help" => {
            io.out(
                k,
                concat!(
                    "jsh — OpenWebContainer shell\n\n",
                    "Builtins: cd pwd echo printf export unset set shift exit source . eval exec read\n",
                    "          alias unalias history type command test [ jobs wait true false help\n",
                    "Commands: node npm npx pnpm yarn ls cat cp mv rm mkdir rmdir touch ln head tail\n",
                    "          wc grep sort uniq find tree which env printenv clear sleep date uname\n",
                    "          whoami hostname basename dirname realpath readlink seq tee xargs kill ps\n",
                    "          du stat curl wget open\n",
                ),
            );
            0
        }
        _ => {
            let _ = assigns;
            return None;
        }
    };
    Some(status)
}

pub fn is_shell_builtin(name: &str) -> bool {
    matches!(
        name,
        "cd" | "pwd"
            | "echo"
            | "printf"
            | "export"
            | "unset"
            | "set"
            | "shift"
            | "exit"
            | "return"
            | "break"
            | "continue"
            | "true"
            | "false"
            | ":"
            | "source"
            | "."
            | "eval"
            | "exec"
            | "read"
            | "alias"
            | "unalias"
            | "history"
            | "type"
            | "command"
            | "test"
            | "["
            | "jobs"
            | "wait"
            | "help"
    )
}

pub fn which(sh: &Shell, name: &str) -> Option<String> {
    let path_var = sh.get_var("PATH").unwrap_or_default();
    let cwd = sh.cwd.borrow().clone();
    for dir in path_var.split(':').filter(|d| !d.is_empty()) {
        let p = path::join(&path::resolve(&cwd, dir), name);
        if sh.k.vfs().is_file(&p) {
            return Some(p);
        }
    }
    None
}

fn eval_test(sh: &Shell, a: &[String]) -> bool {
    let vfs = sh.k.vfs();
    let cwd = sh.cwd.borrow().clone();
    let p = |s: &str| path::resolve(&cwd, s);
    if a.is_empty() {
        return false;
    }
    if a[0] == "!" {
        drop(vfs);
        return !eval_test(sh, &a[1..]);
    }
    if let Some(i) = a.iter().position(|x| x == "-a" || x == "-o") {
        let is_and = a[i] == "-a";
        drop(vfs);
        let l = eval_test(sh, &a[..i]);
        let r = eval_test(sh, &a[i + 1..]);
        return if is_and { l && r } else { l || r };
    }
    match a.len() {
        1 => !a[0].is_empty(),
        2 => {
            let v = &a[1];
            match a[0].as_str() {
                "-z" => v.is_empty(),
                "-n" => !v.is_empty(),
                "-e" | "-a" => vfs.exists(&p(v)),
                "-f" => vfs.is_file(&p(v)),
                "-d" => vfs.is_dir(&p(v)),
                "-s" => vfs.stat(&p(v)).map(|s| s.size > 0).unwrap_or(false),
                "-L" | "-h" => vfs.lstat(&p(v)).map(|s| s.file_type == FileType::Symlink).unwrap_or(false),
                "-x" => vfs.stat(&p(v)).map(|s| s.mode & 0o111 != 0).unwrap_or(false),
                "-r" | "-w" => vfs.exists(&p(v)),
                _ => false,
            }
        }
        3 => {
            let (l, op, r) = (&a[0], a[1].as_str(), &a[2]);
            let num = |s: &str| s.trim().parse::<i64>().unwrap_or(0);
            match op {
                "=" | "==" => l == r,
                "!=" => l != r,
                "-eq" => num(l) == num(r),
                "-ne" => num(l) != num(r),
                "-lt" => num(l) < num(r),
                "-le" => num(l) <= num(r),
                "-gt" => num(l) > num(r),
                "-ge" => num(l) >= num(r),
                "<" => l < r,
                ">" => l > r,
                _ => false,
            }
        }
        _ => false,
    }
}

async fn apply_redirs(sh: &Rc<Shell>, redirs: &[Redir], mut io: Io) -> Result<Io, String> {
    for r in redirs {
        let fd = r.fd as usize;
        if fd > 2 {
            continue;
        }
        let cwd = sh.cwd.borrow().clone();
        match &r.kind {
            RedirKind::Heredoc { body, expand } => {
                let text = if *expand { expand_heredoc(sh, body, &io).await } else { body.clone() };
                let (rd, w) = Pipe::new();
                let _ = w.write(text.as_bytes());
                drop(w);
                io.fds[fd] = Rc::new(OpenFile::PipeR(rd));
                continue;
            }
            RedirKind::HereString => {
                let text = expand_single(sh, &r.target, &io).await?;
                let (rd, w) = Pipe::new();
                let _ = w.write(format!("{}\n", text).as_bytes());
                drop(w);
                io.fds[fd] = Rc::new(OpenFile::PipeR(rd));
                continue;
            }
            _ => {}
        }
        let target = expand_single(sh, &r.target, &io).await?;
        let open = |flags: &str| -> Result<Rc<OpenFile>, String> {
            let p = path::resolve(&cwd, &target);
            sh.k.open_file(&p, flags).map_err(|e| format!("{}: {}", target, e.description()))
        };
        match r.kind {
            RedirKind::Out => io.fds[fd] = open("w")?,
            RedirKind::Append => io.fds[fd] = open("a")?,
            RedirKind::In => io.fds[fd] = open("r")?,
            RedirKind::OutErr => {
                let f = open("w")?;
                io.fds[1] = f.clone();
                io.fds[2] = f;
            }
            RedirKind::AppendErr => {
                let f = open("a")?;
                io.fds[1] = f.clone();
                io.fds[2] = f;
            }
            RedirKind::DupOut | RedirKind::DupIn => {
                if target == "-" {
                    io.fds[fd] = Rc::new(OpenFile::Null);
                } else {
                    let src: usize = target.parse().map_err(|_| format!("{}: bad file descriptor", target))?;
                    if src > 2 {
                        return Err(format!("{}: bad file descriptor", target));
                    }
                    io.fds[fd] = io.fds[src].clone();
                }
            }
            _ => {}
        }
    }
    Ok(io)
}

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

/// A piece of an expanded word: text plus whether it's protected from splitting/globbing.
#[derive(Clone, Debug)]
struct Seg {
    text: String,
    quoted: bool,
    /// came from an unquoted expansion (subject to field splitting)
    split: bool,
}

fn expand_parts<'a>(sh: &'a Rc<Shell>, w: &'a Word, io: &'a Io) -> LocalBoxFuture<'a, Result<Vec<Seg>, String>> {
    Box::pin(async move {
        let mut out = Vec::new();
        for part in w {
            match part {
                Part::Lit(s) => out.push(Seg { text: s.clone(), quoted: false, split: false }),
                Part::Quoted(s) => out.push(Seg { text: s.clone(), quoted: true, split: false }),
                Part::Tilde(user) => {
                    let t = if user.is_empty() { sh.home() } else { format!("/home/{}", user) };
                    out.push(Seg { text: t, quoted: true, split: false });
                }
                Part::Var { name, quoted } => {
                    if (name == "@") && *quoted {
                        // "$@" expands to separate fields
                        let args: Vec<String> = sh.args.borrow().iter().skip(1).cloned().collect();
                        for (i, a) in args.iter().enumerate() {
                            if i > 0 {
                                out.push(Seg { text: "\u{0}".into(), quoted: false, split: true });
                            }
                            out.push(Seg { text: a.clone(), quoted: true, split: false });
                        }
                        continue;
                    }
                    let v = sh.get_var(name).unwrap_or_default();
                    out.push(Seg { text: v, quoted: *quoted, split: !*quoted });
                }
                Part::Len(name) => {
                    let v = sh.get_var(name).unwrap_or_default();
                    out.push(Seg { text: v.chars().count().to_string(), quoted: true, split: false });
                }
                Part::VarOp { name, op, arg, quoted } => {
                    let cur = sh.get_var(name);
                    let unset_or_empty = |v: &Option<String>| v.as_ref().map(|s| s.is_empty()).unwrap_or(true);
                    let null_counts = op.starts_with(':');
                    let missing = if null_counts { unset_or_empty(&cur) } else { cur.is_none() };
                    let argv = expand_single_inner(sh, arg, io).await?;
                    let val = match op.trim_start_matches(':') {
                        "-" => {
                            if missing {
                                argv
                            } else {
                                cur.unwrap_or_default()
                            }
                        }
                        "=" => {
                            if missing {
                                sh.set_var(name, &argv);
                                argv
                            } else {
                                cur.unwrap_or_default()
                            }
                        }
                        "+" => {
                            if missing {
                                String::new()
                            } else {
                                argv
                            }
                        }
                        "?" => {
                            if missing {
                                return Err(format!(
                                    "{}: {}",
                                    name,
                                    if argv.is_empty() { "parameter not set".into() } else { argv }
                                ));
                            }
                            cur.unwrap_or_default()
                        }
                        "#" | "##" => {
                            let v = cur.unwrap_or_default();
                            strip_prefix_glob(&v, &argv, op == "##")
                        }
                        "%" | "%%" => {
                            let v = cur.unwrap_or_default();
                            strip_suffix_glob(&v, &argv, op == "%%")
                        }
                        _ => cur.unwrap_or_default(),
                    };
                    out.push(Seg { text: val, quoted: *quoted, split: !*quoted });
                }
                Part::Cmd { list, quoted } => {
                    let text = capture(sh, (**list).clone(), io).await;
                    let text = text.trim_end_matches('\n').to_string();
                    out.push(Seg { text, quoted: *quoted, split: !*quoted });
                }
                Part::Arith { expr, quoted } => {
                    // expand variables in the expression first
                    let e = expr.clone();
                    let vars = sh.vars.borrow().clone();
                    let v = arith(&e, &|n| vars.get(n).and_then(|v| v.trim().parse::<i64>().ok()).unwrap_or(0));
                    out.push(Seg { text: v.to_string(), quoted: *quoted, split: false });
                }
            }
        }
        Ok(out)
    })
}

async fn capture(sh: &Rc<Shell>, list: List, io: &Io) -> String {
    let (r, w) = Pipe::new();
    let mut sub_io = io.clone();
    sub_io.fds[1] = Rc::new(OpenFile::PipeW(w));
    let sub = sh.fork();
    let run = exec_list(sub, list, sub_io);
    let read = async move {
        let mut all = Vec::new();
        loop {
            let d = r.0.read(65536).await;
            if d.is_empty() {
                break;
            }
            all.extend(d);
        }
        all
    };
    let (status, out) = futures::join!(run, read);
    sh.status.set(status);
    String::from_utf8_lossy(&out).into_owned()
}

fn expand_single_inner<'a>(sh: &'a Rc<Shell>, w: &'a Word, io: &'a Io) -> LocalBoxFuture<'a, Result<String, String>> {
    Box::pin(async move {
        let segs = expand_parts(sh, w, io).await?;
        Ok(segs.into_iter().map(|s| if s.text == "\u{0}" && s.split { " ".into() } else { s.text }).collect())
    })
}

pub async fn expand_single(sh: &Rc<Shell>, w: &Word, io: &Io) -> Result<String, String> {
    expand_single_inner(sh, w, io).await
}

async fn expand_pattern(sh: &Rc<Shell>, w: &Word, io: &Io) -> String {
    let segs = expand_parts(sh, w, io).await.unwrap_or_default();
    segs.into_iter().map(|s| if s.quoted { glob_escape(&s.text) } else { s.text }).collect()
}

async fn expand_heredoc(sh: &Rc<Shell>, body: &str, io: &Io) -> String {
    // Treat the body like a double-quoted string: expand $VAR, ${...}, $(...)
    let mut src = String::from("\"");
    for c in body.chars() {
        if c == '"' {
            src.push_str("\\\"");
        } else {
            src.push(c);
        }
    }
    src.push('"');
    match parse::parse(&format!("x {}", src)) {
        Ok(list) => {
            if let Some((ao, _)) = list.items.first() {
                if let Some(Command::Simple(s)) = ao.first.cmds.first() {
                    if let Some(w) = s.words.get(1) {
                        return expand_single(sh, w, io).await.unwrap_or_else(|_| body.to_string());
                    }
                }
            }
            body.to_string()
        }
        Err(_) => body.to_string(),
    }
}

fn glob_escape(s: &str) -> String {
    let mut o = String::new();
    for c in s.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            o.push('\\');
        }
        o.push(c);
    }
    o
}

pub async fn expand_words(sh: &Rc<Shell>, words: &[Word], io: &Io) -> Result<Vec<String>, String> {
    let ifs = sh.get_var("IFS").unwrap_or_else(|| " \t\n".into());
    let mut result = Vec::new();
    for w in words {
        let segs = expand_parts(sh, w, io).await?;
        // Field splitting
        let mut fields: Vec<Vec<Seg>> = vec![vec![]];
        let mut any_quoted = false;
        for seg in segs {
            if seg.quoted {
                any_quoted = true;
            }
            if seg.split && seg.text == "\u{0}" {
                fields.push(vec![]);
                continue;
            }
            if seg.split && !ifs.is_empty() {
                let mut first = true;
                for piece in seg.text.split(|c| ifs.contains(c)) {
                    if !first {
                        fields.push(vec![]);
                    }
                    first = false;
                    if !piece.is_empty() {
                        fields.last_mut().unwrap().push(Seg { text: piece.to_string(), quoted: false, split: false });
                    }
                }
            } else {
                fields.last_mut().unwrap().push(seg);
            }
        }
        for f in fields {
            if f.is_empty() {
                continue;
            }
            let has_glob = f.iter().any(|s| !s.quoted && s.text.contains(['*', '?', '[']));
            let literal: String = f.iter().map(|s| s.text.as_str()).collect();
            if has_glob {
                let pattern: String =
                    f.iter().map(|s| if s.quoted { glob_escape(&s.text) } else { s.text.clone() }).collect();
                let matches = glob(sh, &pattern);
                if matches.is_empty() {
                    result.push(literal);
                } else {
                    result.extend(matches);
                }
            } else {
                result.push(literal);
            }
        }
        if any_quoted && result.is_empty() && w.iter().all(|p| matches!(p, Part::Quoted(s) if s.is_empty())) {
            result.push(String::new());
        }
    }
    Ok(result)
}

/// Expand a glob pattern against the filesystem.
pub fn glob(sh: &Shell, pattern: &str) -> Vec<String> {
    let cwd = sh.cwd.borrow().clone();
    let absolute = pattern.starts_with('/');
    let comps: Vec<&str> = pattern.split('/').filter(|c| !c.is_empty()).collect();
    let mut cands: Vec<(String, String)> = vec![(if absolute { "/".into() } else { cwd.clone() }, String::new())];
    let vfs = sh.k.vfs();
    for (i, comp) in comps.iter().enumerate() {
        let last = i + 1 == comps.len();
        let mut next = Vec::new();
        let is_pat = comp.contains(['*', '?', '[']);
        for (dir, shown) in &cands {
            let join_shown = |name: &str| {
                if shown.is_empty() {
                    if absolute {
                        format!("/{}", name)
                    } else {
                        name.to_string()
                    }
                } else {
                    format!("{}/{}", shown, name)
                }
            };
            if !is_pat {
                let unescaped = comp.replace('\\', "");
                let p = path::join(dir, &unescaped);
                if vfs.exists(&p) || (*comp == "..") {
                    next.push((p, join_shown(&unescaped)));
                }
                continue;
            }
            if comp.starts_with("**") && comp.len() == 2 {
                // recursive: include dir itself and all subdirs
                let mut stack = vec![(dir.clone(), shown.clone())];
                while let Some((d, s)) = stack.pop() {
                    next.push((d.clone(), s.clone()));
                    if let Ok(entries) = vfs.readdir(&d) {
                        for (name, ft) in entries {
                            if ft == FileType::Dir && !name.starts_with('.') && name != "node_modules" {
                                let shown2 = if s.is_empty() { name.clone() } else { format!("{}/{}", s, name) };
                                stack.push((path::join(&d, &name), shown2));
                            }
                        }
                    }
                }
                continue;
            }
            if let Ok(entries) = vfs.readdir(dir) {
                for (name, ft) in entries {
                    if name.starts_with('.') && !comp.starts_with('.') {
                        continue;
                    }
                    if !last && ft == FileType::File {
                        continue;
                    }
                    if glob_match(comp, &name) {
                        next.push((path::join(dir, &name), join_shown(&name)));
                    }
                }
            }
        }
        cands = next;
    }
    let mut out: Vec<String> = cands.into_iter().map(|(_, s)| s).filter(|s| !s.is_empty()).collect();
    out.sort();
    out.dedup();
    out
}

/// Shell pattern match (case, ${x#pat}): unlike pathname globbing, `*` also matches `/`.
pub fn pat_match(pat: &str, text: &str) -> bool {
    glob_match(&pat.replace("**", "*").replace('*', "**"), text)
}

fn strip_prefix_glob(v: &str, pat: &str, longest: bool) -> String {
    let idxs: Vec<usize> = v.char_indices().map(|(i, _)| i).chain(std::iter::once(v.len())).collect();
    let iter: Box<dyn Iterator<Item = &usize>> =
        if longest { Box::new(idxs.iter().rev()) } else { Box::new(idxs.iter()) };
    for &i in iter {
        if pat_match(pat, &v[..i]) {
            return v[i..].to_string();
        }
    }
    v.to_string()
}

fn strip_suffix_glob(v: &str, pat: &str, longest: bool) -> String {
    let idxs: Vec<usize> = v.char_indices().map(|(i, _)| i).chain(std::iter::once(v.len())).collect();
    let iter: Box<dyn Iterator<Item = &usize>> =
        if longest { Box::new(idxs.iter()) } else { Box::new(idxs.iter().rev()) };
    for &i in iter {
        if pat_match(pat, &v[i..]) {
            return v[..i].to_string();
        }
    }
    v.to_string()
}

/// Tiny integer arithmetic evaluator for `$(( ))`.
fn arith(expr: &str, var: &dyn Fn(&str) -> i64) -> i64 {
    let toks: Vec<char> = expr.chars().collect();
    struct P<'a> {
        t: &'a [char],
        i: usize,
        var: &'a dyn Fn(&str) -> i64,
    }
    impl P<'_> {
        fn ws(&mut self) {
            while self.i < self.t.len() && self.t[self.i].is_whitespace() {
                self.i += 1;
            }
        }
        fn peek(&mut self) -> Option<char> {
            self.ws();
            self.t.get(self.i).copied()
        }
        fn eat(&mut self, s: &str) -> bool {
            self.ws();
            let cs: Vec<char> = s.chars().collect();
            if self.t[self.i..].starts_with(&cs) {
                self.i += cs.len();
                true
            } else {
                false
            }
        }
        fn primary(&mut self) -> i64 {
            match self.peek() {
                Some('(') => {
                    self.i += 1;
                    let v = self.cmp();
                    self.eat(")");
                    v
                }
                Some('-') => {
                    self.i += 1;
                    -self.primary()
                }
                Some('+') => {
                    self.i += 1;
                    self.primary()
                }
                Some('!') => {
                    self.i += 1;
                    (self.primary() == 0) as i64
                }
                Some(c) if c.is_ascii_digit() => {
                    let s = self.i;
                    while self.i < self.t.len() && self.t[self.i].is_ascii_alphanumeric() {
                        self.i += 1;
                    }
                    let lit: String = self.t[s..self.i].iter().collect();
                    if let Some(h) = lit.strip_prefix("0x") {
                        i64::from_str_radix(h, 16).unwrap_or(0)
                    } else {
                        lit.parse().unwrap_or(0)
                    }
                }
                Some(c) if c.is_alphabetic() || c == '_' || c == '$' => {
                    if c == '$' {
                        self.i += 1;
                    }
                    let s = self.i;
                    while self.i < self.t.len() && (self.t[self.i].is_alphanumeric() || self.t[self.i] == '_') {
                        self.i += 1;
                    }
                    let name: String = self.t[s..self.i].iter().collect();
                    (self.var)(&name)
                }
                _ => 0,
            }
        }
        fn mul(&mut self) -> i64 {
            let mut v = self.primary();
            loop {
                if self.eat("*") {
                    v = v.wrapping_mul(self.primary());
                } else if self.eat("/") {
                    let d = self.primary();
                    v = if d == 0 { 0 } else { v / d };
                } else if self.eat("%") {
                    let d = self.primary();
                    v = if d == 0 { 0 } else { v % d };
                } else {
                    return v;
                }
            }
        }
        fn add(&mut self) -> i64 {
            let mut v = self.mul();
            loop {
                if self.eat("+") {
                    v = v.wrapping_add(self.mul());
                } else if self.eat("-") {
                    v = v.wrapping_sub(self.mul());
                } else {
                    return v;
                }
            }
        }
        fn cmp(&mut self) -> i64 {
            let v = self.add();
            for (op, f) in [
                ("==", (|a, b| a == b) as fn(i64, i64) -> bool),
                ("!=", |a, b| a != b),
                ("<=", |a, b| a <= b),
                (">=", |a, b| a >= b),
                ("<", |a, b| a < b),
                (">", |a, b| a > b),
            ] {
                if self.eat(op) {
                    let r = self.add();
                    return f(v, r) as i64;
                }
            }
            v
        }
    }
    let mut p = P { t: &toks, i: 0, var };
    p.cmp()
}

pub fn unescape(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('e') | Some('E') => out.push('\x1b'),
            Some('a') => out.push('\x07'),
            Some('b') => out.push('\x08'),
            Some('0') => {
                let mut v = 0u32;
                for _ in 0..3 {
                    match chars.peek() {
                        Some(d @ '0'..='7') => {
                            v = v * 8 + d.to_digit(8).unwrap();
                            chars.next();
                        }
                        _ => break,
                    }
                }
                if let Some(ch) = char::from_u32(v) {
                    out.push(ch);
                }
            }
            Some('x') => {
                let mut v = 0u32;
                for _ in 0..2 {
                    match chars.peek() {
                        Some(d) if d.is_ascii_hexdigit() => {
                            v = v * 16 + d.to_digit(16).unwrap();
                            chars.next();
                        }
                        _ => break,
                    }
                }
                if let Some(ch) = char::from_u32(v) {
                    out.push(ch);
                }
            }
            Some('\\') => out.push('\\'),
            Some(o) => {
                out.push('\\');
                out.push(o);
            }
            None => out.push('\\'),
        }
    }
    out
}

pub fn printf(fmt: &str, args: &[String]) -> String {
    let fmt = unescape(fmt);
    let mut out = String::new();
    let mut ai = 0;
    loop {
        let mut chars = fmt.chars().peekable();
        let mut used = false;
        while let Some(c) = chars.next() {
            if c != '%' {
                out.push(c);
                continue;
            }
            let mut spec = String::new();
            while let Some(&n) = chars.peek() {
                if n.is_ascii_digit() || n == '-' || n == '.' || n == '+' || n == ' ' || n == '0' {
                    spec.push(n);
                    chars.next();
                } else {
                    break;
                }
            }
            let conv = chars.next().unwrap_or('%');
            if conv == '%' {
                out.push('%');
                continue;
            }
            used = true;
            let arg = args.get(ai).cloned().unwrap_or_default();
            ai += 1;
            let left = spec.starts_with('-');
            let zero = spec.starts_with('0');
            let width: usize =
                spec.trim_start_matches(['-', '0', '+', ' ']).split('.').next().unwrap_or("").parse().unwrap_or(0);
            let prec: Option<usize> = spec.split('.').nth(1).and_then(|p| p.parse().ok());
            let body = match conv {
                'd' | 'i' => arg.trim().parse::<i64>().unwrap_or(0).to_string(),
                'f' => format!("{:.*}", prec.unwrap_or(6), arg.trim().parse::<f64>().unwrap_or(0.0)),
                'x' => format!("{:x}", arg.trim().parse::<i64>().unwrap_or(0)),
                'X' => format!("{:X}", arg.trim().parse::<i64>().unwrap_or(0)),
                'o' => format!("{:o}", arg.trim().parse::<i64>().unwrap_or(0)),
                'c' => arg.chars().next().map(|c| c.to_string()).unwrap_or_default(),
                'b' => unescape(&arg),
                _ => match prec {
                    Some(p) => arg.chars().take(p).collect(),
                    None => arg,
                },
            };
            let pad = width.saturating_sub(body.chars().count());
            if left {
                out.push_str(&body);
                out.push_str(&" ".repeat(pad));
            } else {
                out.push_str(&(if zero && conv != 's' { "0" } else { " " }).repeat(pad));
                out.push_str(&body);
            }
        }
        if !used || ai >= args.len() {
            break;
        }
    }
    out
}

pub fn shell_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c)) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

pub async fn run_script(sh: Rc<Shell>, src: &str, io: Io) -> i32 {
    match parse::parse(src) {
        Ok(list) => exec_list(sh, list, io).await,
        Err(e) => {
            io.err(&sh.k, &format!("jsh: {}\n", e));
            2
        }
    }
}

/// `jsh` / `sh` / `bash` native main.
pub fn sh_main(ctx: Ctx) -> LocalBoxFuture<'static, i32> {
    Box::pin(async move {
        let args: Vec<String> = ctx.argv[1..].to_vec();
        let io = Io { fds: [ctx.stdin.clone(), ctx.stdout.clone(), ctx.stderr.clone()] };
        let mut i = 0;
        let mut command: Option<String> = None;
        let mut errexit = false;
        while i < args.len() {
            match args[i].as_str() {
                "-c" => {
                    command = args.get(i + 1).cloned();
                    i += 2;
                    break;
                }
                "-e" => errexit = true,
                "-l" | "-i" | "-x" | "--login" | "-s" | "--norc" | "--noprofile" => {}
                "-ec" | "-ce" => {
                    errexit = true;
                    command = args.get(i + 1).cloned();
                    i += 2;
                    break;
                }
                _ => break,
            }
            i += 1;
        }
        let rest: Vec<String> = args[i.min(args.len())..].to_vec();
        let interactive = command.is_none() && rest.is_empty() && ctx.stdin.is_tty();
        let sh = Shell::new(&ctx, interactive);
        sh.errexit.set(errexit);
        if let Some(cmd) = command {
            let mut a = vec![rest.first().cloned().unwrap_or_else(|| "jsh".into())];
            a.extend(rest.iter().skip(1).cloned());
            *sh.args.borrow_mut() = a;
            let st = run_script(sh.clone(), &cmd, io).await;
            return sh.exit.get().unwrap_or(st);
        }
        if let Some(file) = rest.first() {
            *sh.args.borrow_mut() = rest.clone();
            let p = ctx.abs(file);
            let src = match ctx.k.vfs().read_to_string(&p) {
                Ok(s) => s,
                Err(_) => {
                    ctx.err(&format!("jsh: {}: No such file or directory\n", file));
                    return 127;
                }
            };
            let src =
                if src.starts_with("#!") { src.split_once('\n').map(|x| x.1).unwrap_or("").to_string() } else { src };
            let st = run_script(sh.clone(), &src, io).await;
            return sh.exit.get().unwrap_or(st);
        }
        if !interactive {
            let src = String::from_utf8_lossy(&ctx.read_all().await).to_string();
            let st = run_script(sh.clone(), &src, io).await;
            return sh.exit.get().unwrap_or(st);
        }
        interactive_loop(sh, ctx, io).await
    })
}

async fn interactive_loop(sh: Rc<Shell>, ctx: Ctx, io: Io) -> i32 {
    let tty = sh.tty.clone().expect("interactive shell needs a tty");
    // rc file
    let rc = path::join(&sh.home(), ".jshrc");
    // Bind first: an `if let` scrutinee would keep the VFS borrowed while the rc file runs.
    let rc_src = ctx.k.vfs().read_to_string(&rc);
    if let Ok(src) = rc_src {
        run_script(sh.clone(), &src, io.clone()).await;
    }
    let mut buffer = String::new();
    loop {
        if let Some(code) = sh.exit.get() {
            return code;
        }
        tty.fg_pgid.set(sh.pgid);
        let prompt = if buffer.is_empty() { sh.prompt() } else { "\x1b[90m>\x1b[0m ".to_string() };
        let completer = {
            let sh = sh.clone();
            move |line: &str, cursor: usize| complete(&sh, line, cursor)
        };
        let history = sh.history.borrow().clone();
        let line = editor::read_line(&ctx.k, &tty, &prompt, &history, &completer).await;
        tty.set_raw(false);
        let Some(line) = line else {
            if !buffer.is_empty() {
                buffer.clear();
                continue;
            }
            io.out(&ctx.k, "exit\n");
            return sh.status.get();
        };
        if line == "\u{3}" {
            buffer.clear();
            sh.status.set(130);
            continue;
        }
        if !buffer.is_empty() {
            buffer.push('\n');
        }
        buffer.push_str(&line);
        if buffer.trim().is_empty() {
            buffer.clear();
            continue;
        }
        match parse::parse(&buffer) {
            Err(parse::ParseError::Incomplete(_)) => continue,
            Err(e) => {
                io.err(&ctx.k, &format!("jsh: {}\n", e));
                sh.status.set(2);
            }
            Ok(list) => {
                {
                    let mut h = sh.history.borrow_mut();
                    if h.last() != Some(&buffer) {
                        h.push(buffer.clone());
                    }
                }
                let st = exec_list(sh.clone(), list, io.clone()).await;
                sh.status.set(st);
                sh.jobs.borrow_mut().retain(|(p, _)| ctx.k.is_alive(*p));
            }
        }
        buffer.clear();
    }
}

/// Tab completion: commands for the first word, paths otherwise.
pub fn complete(sh: &Rc<Shell>, line: &str, cursor: usize) -> Vec<String> {
    let before: String = line.chars().take(cursor).collect();
    let word_start = before.rfind([' ', '\t', '|', ';', '&', '<', '>']).map(|i| i + 1).unwrap_or(0);
    let word = &before[word_start..];
    let is_cmd = before[..word_start].trim().is_empty() || before[..word_start].trim_end().ends_with(['|', ';', '&']);
    let mut out = Vec::new();
    if is_cmd && !word.contains('/') {
        let mut names: Vec<String> = Vec::new();
        for b in ["cd", "pwd", "echo", "export", "exit", "source", "history", "help", "type", "alias", "test"] {
            names.push(b.into());
        }
        let path_var = sh.get_var("PATH").unwrap_or_default();
        let cwd = sh.cwd.borrow().clone();
        for dir in path_var.split(':').filter(|d| !d.is_empty()) {
            if let Ok(entries) = sh.k.vfs().readdir(&path::resolve(&cwd, dir)) {
                names.extend(entries.into_iter().map(|(n, _)| n));
            }
        }
        names.extend(sh.funcs.borrow().keys().cloned());
        names.sort();
        names.dedup();
        out.extend(names.into_iter().filter(|n| n.starts_with(word)).map(|n| format!("{} ", n)));
        return out;
    }
    let (dir_part, file_part) = match word.rfind('/') {
        Some(i) => (&word[..=i], &word[i + 1..]),
        None => ("", word),
    };
    let base = if let Some(rest) = dir_part.strip_prefix("~/") {
        path::join(&sh.home(), rest)
    } else {
        path::resolve(&sh.cwd.borrow(), if dir_part.is_empty() { "." } else { dir_part })
    };
    if let Ok(entries) = sh.k.vfs().readdir(&base) {
        for (name, _) in entries {
            if name.starts_with(file_part) && (!name.starts_with('.') || file_part.starts_with('.')) {
                let is_dir = sh.k.vfs().is_dir(&path::join(&base, &name));
                out.push(format!("{}{}{}", dir_part, name, if is_dir { "/" } else { " " }));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arithmetic_and_printf() {
        let e = "1 + 2 * (3 - 1) == 5".to_string();
        assert_eq!(arith(&e, &|_| 0), 1);
        let e = "x * 3".to_string();
        assert_eq!(arith(&e, &|_| 7), 21);
        assert_eq!(printf("%s-%5d|%-3s|\\n", &["a".into(), "42".into(), "b".into()]), "a-   42|b  |\n");
        assert_eq!(unescape("a\\tb\\x41"), "a\tbA");
        assert_eq!(strip_suffix_glob("file.tar.gz", ".*", false), "file.tar");
        assert_eq!(strip_suffix_glob("file.tar.gz", ".*", true), "file");
        assert_eq!(strip_prefix_glob("/a/b/c", "*/", true), "c");
    }
}
