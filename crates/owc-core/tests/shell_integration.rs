//! End-to-end tests of the kernel + shell + coreutils, run natively with a fake host.

use futures::executor::LocalPool;
use futures::future::LocalBoxFuture;
use futures::task::LocalSpawnExt;
use owc_core::kernel::host::{FetchRequest, FetchResponse, Host};
use owc_core::kernel::{Kernel, Pid};
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

struct TestHost {
    spawner: futures::executor::LocalSpawner,
    out: RefCell<HashMap<u32, Vec<u8>>>,
    events: RefCell<Vec<(String, Value)>>,
    /// (pid, chan, message) posted to worker threads, and (pid, chan) of completed syscalls.
    posts: RefCell<Vec<(Pid, u32, Value)>>,
    completions: RefCell<Vec<(Pid, u32)>>,
    now: Cell<f64>,
}

impl Host for TestHost {
    fn spawn_worker(&self, _pid: Pid, _init: Value) {}
    fn terminate_worker(&self, _pid: Pid) {}
    fn post(&self, pid: Pid, chan: u32, msg: Value, _bin: Option<Vec<u8>>) {
        self.posts.borrow_mut().push((pid, chan, msg));
    }
    fn complete_syscall(&self, pid: Pid, chan: u32, _resp: Vec<u8>) {
        self.completions.borrow_mut().push((pid, chan));
    }
    fn output(&self, sink: u32, data: &[u8]) {
        self.out.borrow_mut().entry(sink).or_default().extend_from_slice(data);
    }
    fn event(&self, name: &str, data: Value) {
        self.events.borrow_mut().push((name.to_string(), data));
    }
    fn http_head(&self, _req: u32, _status: u16, _headers: Vec<(String, String)>) {}
    fn http_chunk(&self, _req: u32, _data: &[u8]) {}
    fn http_end(&self, _req: u32, _error: Option<String>) {}
    fn sock_data(&self, _sock: u32, _data: &[u8]) {}
    fn sock_closed(&self, _sock: u32) {}
    fn fetch(&self, _req: FetchRequest) -> LocalBoxFuture<'static, Result<FetchResponse, String>> {
        Box::pin(async { Err("offline".to_string()) })
    }
    fn sleep(&self, ms: f64) -> LocalBoxFuture<'static, ()> {
        self.now.set(self.now.get() + ms);
        Box::pin(async {})
    }
    fn spawn_local(&self, fut: LocalBoxFuture<'static, ()>) {
        self.spawner.spawn_local(fut).unwrap();
    }
    fn now(&self) -> f64 {
        self.now.set(self.now.get() + 1.0);
        1_700_000_000_000.0 + self.now.get()
    }
}

fn setup() -> (LocalPool, Rc<TestHost>, Kernel) {
    let pool = LocalPool::new();
    let host = Rc::new(TestHost {
        spawner: pool.spawner(),
        out: RefCell::new(HashMap::new()),
        events: RefCell::new(Vec::new()),
        posts: RefCell::new(Vec::new()),
        completions: RefCell::new(Vec::new()),
        now: Cell::new(0.0),
    });
    let k = Kernel::new(host.clone(), "project");
    (pool, host, k)
}

fn run(script: &str) -> (String, i32, Kernel) {
    let (mut pool, host, k) = setup();
    let pid = k.api_spawn("sh", vec!["-c".into(), script.into()], None, None, None, 7).unwrap();
    pool.run_until_stalled();
    let code = k.exit_cell(pid).and_then(|c| c.code()).expect("process did not exit");
    let out = String::from_utf8_lossy(host.out.borrow().get(&7).map(|v| v.as_slice()).unwrap_or(&[])).to_string();
    (out, code, k)
}

#[test]
fn echo_pipes_and_redirects() {
    let (out, code, k) = run("echo hello world | cat; echo one > a.txt; echo two >> a.txt; cat a.txt | wc -l; cat nope 2>/dev/null || echo missing");
    assert_eq!(code, 0);
    assert_eq!(out, "hello world\none\ntwo\n2\nmissing\n".replace("one\ntwo\n", ""));
    assert_eq!(k.vfs().read_to_string("/home/project/a.txt").unwrap(), "one\ntwo\n");
}

#[test]
fn variables_and_control_flow() {
    let (out, code, _) = run(r#"
        X=world; export Y=yes
        echo "hello $X ${Z:-default} ${#X}"
        if [ "$X" = world ]; then echo eq; else echo ne; fi
        for i in 1 2 3; do printf '%s,' $i; done; echo
        n=0; while [ $n -lt 3 ]; do n=$((n+1)); done; echo n=$n
        case foo.tar.gz in *.gz) echo gz;; *) echo other;; esac
        f() { echo "fn:$1:$#"; return 3; }; f a b; echo rc=$?
        echo "$(echo nested $(echo deep))"
        false && echo no || echo yes
        p=/a/b/c.txt; echo ${p##*/} ${p%.*}
    "#);
    assert_eq!(code, 0, "output: {}", out);
    assert_eq!(out, "hello world default 5\neq\n1,2,3,\nn=3\ngz\nfn:a:2\nrc=3\nnested deep\nyes\nc.txt /a/b/c\n");
}

#[test]
fn filesystem_commands() {
    let (out, code, k) = run(
        "mkdir -p src/lib && touch src/lib/a.js src/b.js && cp -r src dst && mv dst/b.js dst/c.js && ls dst && ls dst/lib && rm -r src && ls && echo *.txt; echo x > f.txt; echo *.txt; ln -s f.txt link; cat link",
    );
    assert_eq!(code, 0, "{}", out);
    assert_eq!(out, "c.js\nlib\na.js\ndst\n*.txt\nf.txt\nx\n");
    assert!(k.vfs().is_file("/home/project/dst/lib/a.js"));
}

#[test]
fn grep_sort_uniq_head() {
    let (out, code, _) = run("printf 'b\\na\\nb\\nc\\n' > l.txt; sort l.txt | uniq -c; grep -n b l.txt; seq 1 100 | head -n 3; cat l.txt | grep -v b | sort -r");
    assert_eq!(code, 0, "{}", out);
    assert_eq!(out, "      1 a\n      2 b\n      1 c\n1:b\n3:b\n1\n2\n3\nc\na\n");
}

#[test]
fn exit_codes_and_not_found() {
    let (out, code, _) = run("nosuchcmd; echo $?; exit 4");
    assert_eq!(code, 4);
    assert!(out.contains("command not found: nosuchcmd"));
    assert!(out.contains("127"));
}

#[test]
fn heredoc_and_subshell() {
    let (out, code, _) = run("N=bob; cat <<EOF\nhi $N\nEOF\n(cd /tmp && pwd); pwd; cd /tmp; pwd");
    assert_eq!(code, 0, "{}", out);
    assert_eq!(out, "hi bob\n/tmp\n/home/project\n/tmp\n");
}

#[test]
fn which_and_scripts() {
    let (out, code, _) =
        run("which node npm ls; echo 'echo from script $1' > s.sh; sh s.sh arg; chmod +x s.sh; ./s.sh two");
    assert_eq!(code, 0, "{}", out);
    assert_eq!(out, "/usr/local/bin/node\n/usr/local/bin/npm\n/bin/ls\nfrom script arg\nfrom script two\n");
}

#[test]
fn npm_run_scripts() {
    let (out, code, _) = run(
        r#"echo '{"name":"app","version":"1.0.0","scripts":{"pre":"echo pre","hello":"echo hello $npm_package_name","prehello":"echo before"}}' > package.json; npm run hello -- extra; npm run nope; echo rc=$?"#,
    );
    assert!(out.contains("> app@1.0.0 hello"), "{}", out);
    assert!(out.contains("before\n"), "{}", out);
    assert!(out.contains("hello app extra\n"), "{}", out);
    assert!(out.contains("Missing script: \"nope\""), "{}", out);
    assert!(out.ends_with("rc=1\n"), "{}", out);
    assert_eq!(code, 0);
}

#[test]
fn interactive_tty_line_editing() {
    let (mut pool, host, k) = setup();
    let pid = k.api_spawn("jsh", vec![], None, None, Some((80, 24)), 9).unwrap();
    pool.run_until_stalled();
    k.api_input(pid, b"echo abc\x7fd\r");
    pool.run_until_stalled();
    k.api_input(pid, b"ech\to hi\r");
    pool.run_until_stalled();
    k.api_input(pid, b"\x1b[A\r");
    pool.run_until_stalled();
    k.api_input(pid, b"exit 3\r");
    pool.run_until_stalled();
    let out = String::from_utf8_lossy(host.out.borrow().get(&9).unwrap()).to_string();
    assert!(out.contains("abd\r\n"), "{:?}", out);
    assert!(out.matches("hi\r\n").count() >= 2, "{:?}", out);
    assert_eq!(k.exit_cell(pid).and_then(|c| c.code()), Some(3));
}

#[test]
fn background_jobs_are_tracked() {
    let (out, code, _k) = run("sleep 1 & echo \"bg=$!\"; jobs; wait; echo waited");
    assert_eq!(code, 0);
    let lines: Vec<&str> = out.lines().collect();
    let bg: u32 = lines[0].strip_prefix("bg=").unwrap().parse().expect("$! should be a pid");
    assert!(bg > 0);
    assert!(lines[1].starts_with("[1]  ") && lines[1].ends_with(&bg.to_string()), "jobs output: {out:?}");
    assert_eq!(lines.last(), Some(&"waited"));
}

#[test]
fn closing_terminal_hangs_up_background_jobs() {
    let (mut pool, _host, k) = setup();
    let sh = k.api_spawn("jsh", vec![], None, None, Some((80, 24)), 11).unwrap();
    pool.run_until_stalled();
    // `cat` blocks reading the terminal, so it stays alive as a background job.
    k.api_input(sh, b"cat &\r");
    pool.run_until_stalled();
    let job = k
        .list_processes()
        .iter()
        .find(|p| p["argv"][0] == "cat")
        .and_then(|p| p["pid"].as_u64())
        .expect("background cat should be running") as u32;
    k.signal(sh, "SIGKILL").unwrap();
    pool.run_until_stalled();
    assert!(!k.is_alive(sh));
    assert!(!k.is_alive(job), "background job survived its terminal: {:?}", k.list_processes());
}

/// ^C in a terminal must reach every process of the foreground job, also when the job is a
/// script (`sh -c`, like `npm run dev` -> `sh -c vite`) or a pipeline, and leave the shell alive.
#[test]
fn ctrl_c_stops_scripts_and_pipelines() {
    for line in [&b"sh -c \"sh -c cat\"\r"[..], b"cat | cat\r", b"sh -c cat & sh -c cat\r"] {
        let (mut pool, _host, k) = setup();
        let sh = k.api_spawn("jsh", vec![], None, None, Some((80, 24)), 15).unwrap();
        pool.run_until_stalled();
        k.api_input(sh, line);
        pool.run_until_stalled();
        let cmd = String::from_utf8_lossy(line);
        let running = |k: &Kernel| k.list_processes().iter().filter(|p| p["argv"][0] != "jsh").count();
        assert!(running(&k) >= 2, "{cmd}: job not started: {:?}", k.list_processes());
        k.api_input(sh, b"\x03");
        pool.run_until_stalled();
        assert!(k.is_alive(sh), "{cmd}: ^C killed the shell");
        let left: Vec<String> =
            k.list_processes().iter().filter(|p| p["argv"][0] != "jsh").map(|p| p["argv"].to_string()).collect();
        // A background job (`&`) is not in the foreground group, so it survives ^C.
        let expected = if line.contains(&b'&') { 2 } else { 0 };
        assert_eq!(left.len(), expected, "{cmd}: after ^C: {left:?}");
    }
}

#[test]
fn api_kill_stops_the_whole_process_group() {
    let (mut pool, _host, k) = setup();
    // `cat` blocks on its stdin pipe, so both stay alive until signalled.
    let sh = k.api_spawn("sh", vec!["-c".into(), "cat & cat".into()], None, None, None, 13).unwrap();
    pool.run_until_stalled();
    let cats: Vec<u32> = k
        .list_processes()
        .iter()
        .filter(|p| p["argv"][0] == "cat")
        .filter_map(|p| p["pid"].as_u64().map(|x| x as u32))
        .collect();
    assert_eq!(cats.len(), 2, "{:?}", k.list_processes());
    k.signal_tree(sh, "SIGTERM").unwrap();
    pool.run_until_stalled();
    assert!(!k.is_alive(sh));
    for c in cats {
        assert!(!k.is_alive(c), "child {c} survived: {:?}", k.list_processes());
    }
}

#[test]
fn api_kill_reaches_grandchildren_of_scripts() {
    let (mut pool, _host, k) = setup();
    // sh -> sh -> cat: a script running a script (like `sh -c "npm run dev"`).
    let top = k.api_spawn("sh", vec!["-c".into(), "sh -c cat".into()], None, None, None, 14).unwrap();
    pool.run_until_stalled();
    let cat = k
        .list_processes()
        .iter()
        .find(|p| p["argv"][0] == "cat")
        .and_then(|p| p["pid"].as_u64())
        .expect("cat should be running") as u32;
    k.signal_tree(top, "SIGKILL").unwrap();
    pool.run_until_stalled();
    assert!(!k.is_alive(cat), "grandchild survived: {:?}", k.list_processes());
}

fn sys(k: &Kernel, pid: Pid, chan: u32, req: Value) -> Option<Value> {
    let resp = k.syscall_on(pid, chan, &owc_core::kernel::syscall::encode(&req, &[]))?;
    let n = u32::from_le_bytes(resp[..4].try_into().unwrap()) as usize;
    Some(serde_json::from_slice(&resp[4..4 + n]).unwrap())
}

#[test]
fn worker_threads_get_their_own_events() {
    let (mut pool, host, k) = setup();
    // a worker process (the fake host never starts a Web Worker for it)
    let pid = k.api_spawn("node", vec!["-e".into(), "".into()], None, None, None, 7).unwrap();
    pool.run_until_stalled();
    // deferred syscalls complete on the channel that made them
    assert!(sys(&k, pid, 3, serde_json::json!({ "op": "sleep", "ms": 5 })).is_none());
    pool.run_until_stalled();
    assert_eq!(host.completions.borrow().as_slice(), &[(pid, 3)]);
    // a server listening in thread 3: connections from the main thread are announced to thread 3,
    // and each side's data goes to the thread that owns that end
    let port =
        sys(&k, pid, 3, serde_json::json!({ "op": "listen", "port": 0 })).unwrap()["ok"].as_u64().unwrap() as u16;
    let client =
        sys(&k, pid, 0, serde_json::json!({ "op": "connect", "port": port })).unwrap()["ok"].as_u64().unwrap() as u32;
    let conn = host.posts.borrow().iter().find(|(_, _, m)| m["t"] == "conn").cloned().expect("conn event");
    assert_eq!((conn.0, conn.1), (pid, 3));
    let server_sock = conn.2["id"].as_u64().unwrap() as u32;
    k.net_send(client, b"ping".to_vec());
    k.net_send(server_sock, b"pong".to_vec());
    let data: Vec<(u32, u64)> = host
        .posts
        .borrow()
        .iter()
        .filter(|(_, _, m)| m["t"] == "sockData")
        .map(|(_, c, m)| (*c, m["id"].as_u64().unwrap()))
        .collect();
    assert_eq!(data, vec![(3, server_sock as u64), (0, client as u64)]);
    // when the thread ends, its server goes away but the process lives on
    k.thread_exited(pid, 3);
    assert!(!k.net_is_listening(port));
    assert!(k.is_alive(pid));
}

#[test]
fn shebang_runs_any_interpreter_on_path() {
    // `python3` is installed as a node script, the way language packages install their commands.
    let (_pool, _host, k) = setup();
    let write = |p: &str, s: &str| {
        k.with_vfs(|v| v.write_file(p, s.as_bytes(), owc_core::vfs::WriteOpts::overwrite()).unwrap());
    };
    write("/usr/local/bin/python3", "#!/usr/bin/env node\n");
    write("/home/project/a", "#!/usr/bin/env python3\nprint(1)\n");
    write("/home/project/b", "#!/usr/bin/python3 -u\nprint(1)\n");
    let env = [("PATH".to_string(), "/usr/local/bin:/bin".to_string())].into_iter().collect();
    let resolve = |f: &str| {
        let mut argv = vec![f.to_string(), "x".to_string()];
        k.resolve_command(&mut argv, "/home/project", &env).unwrap();
        argv
    };
    assert_eq!(resolve("./a"), ["node", "/usr/local/bin/python3", "/home/project/a", "x"]);
    assert_eq!(resolve("./b"), ["node", "/usr/local/bin/python3", "-u", "/home/project/b", "x"]);
}

#[test]
fn blocking_sockets_queue_connections_and_buffer_bytes() {
    use owc_core::errno::Errno;
    use owc_core::kernel::blocking::Ready;
    let (mut pool, _host, k) = setup();
    let port = k.blocking_listen(50, 8000).unwrap();
    assert_eq!(k.blocking_accept(50, port), Err(Errno::EAGAIN));
    assert_eq!(k.blocking_accept(51, port), Err(Errno::EINVAL));

    // poll() waits for the connection, then for its bytes
    let wait = k.blocking_poll(vec![port], vec![], None);
    let client = k.blocking_connect(51, port).unwrap();
    assert_eq!(pool.run_until(wait), Ready { ports: vec![port], socks: vec![] });
    let (server, _) = k.blocking_accept(50, port).unwrap();
    assert_eq!(k.blocking_recv(server, 10, false), Err(Errno::EAGAIN));
    k.blocking_send(client, b"hello".to_vec()).unwrap();
    assert_eq!(pool.run_until(k.blocking_poll(vec![], vec![server], None)).socks, [server]);
    assert_eq!(k.blocking_recv(server, 2, true).unwrap(), b"he");
    assert_eq!(k.blocking_recv(server, 2, false).unwrap(), b"he");

    // buffered bytes survive the peer closing; then end of stream, and writes fail
    k.blocking_close(client);
    assert_eq!(k.blocking_recv(server, 10, false).unwrap(), b"llo");
    assert_eq!(k.blocking_recv(server, 10, false).unwrap(), b"");
    assert_eq!(k.blocking_send(server, b"x".to_vec()), Err(Errno::EPIPE));

    // a timeout resolves with nothing ready
    assert_eq!(pool.run_until(k.blocking_poll(vec![port], vec![], Some(5.0))), Ready::default());
}
