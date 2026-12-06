//! Integration tests for the busybox-style applets (run through `sh -c`).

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

#[track_caller]
fn check(script: &str, expected: &str) {
    let (out, code, _) = run(script);
    assert_eq!(out, expected, "script: {}\nexit code: {}", script, code);
}

#[test]
fn sed_basics() {
    check("printf 'a\\nb\\nc\\n' | sed 's/b/B/'", "a\nB\nc\n");
    check("printf 'foo foo\\n' | sed 's/foo/bar/g'", "bar bar\n");
    check("printf 'foo foo foo\\n' | sed 's/foo/X/2'", "foo X foo\n");
    check("printf 'a\\nb\\nc\\n' | sed -n 2p", "b\n");
    check("printf 'a\\nb\\nc\\n' | sed '$d'", "a\nb\n");
    check("printf '1\\n2\\n3\\n4\\n5\\n' | sed -n '2,4p'", "2\n3\n4\n");
    check("printf '1\\n2\\n3\\n4\\n5\\n' | sed '/2/,/4/d'", "1\n5\n");
    check("printf 'hello world\\n' | sed -E 's/(\\w+) (\\w+)/\\2 \\1/'", "world hello\n");
    check("printf 'hello world\\n' | sed 's/\\(hello\\) \\(world\\)/\\2 \\1/'", "world hello\n");
    check("printf 'abc\\n' | sed 's/b/[&]/'", "a[b]c\n");
    check("printf 'abc\\n' | sed 's/.*/\\U&/'", "ABC\n");
    check("printf 'a\\nb\\n' | sed 'a\\\nX'", "a\nX\nb\nX\n");
    check("printf 'a\\nb\\n' | sed '1i top'", "top\na\nb\n");
    check("printf 'a\\nb\\n' | sed '2c changed'", "a\nchanged\n");
    check("printf 'a\\nb\\nc\\n' | sed -n '$='", "3\n");
    check("printf 'a\\nb\\nc\\n' | sed -n '1!G;h;$p'", "c\nb\na\n");
    check("printf 'a\\nb\\nc\\n' | sed 'N;s/\\n/,/'", "a,b\nc\n");
    check("printf 'abc\\n' | sed 'y/abc/xyz/'", "xyz\n");
    check("printf 'a b\\n' | sed -e 's/a/1/' -e 's/b/2/'", "1 2\n");
    check("printf 'x\\n' | sed 's|x|/path/|'", "/path/\n");
    check("printf 'aaa\\n' | sed ':a;s/a/b/;ta'", "bbb\n");
    check("printf '1\\n2\\n3\\n' | sed 2q", "1\n2\n");
    check("printf '1\\n2\\n3\\n4\\n' | sed -n '1~2p'", "1\n3\n");
    check("printf 'a\\nb\\nc\\n' | sed '/b/{s/b/B/;p}'", "a\nB\nB\nc\n");
    check("printf 'no newline' | sed s/no/yes/", "yes newline");
    check("printf 'Hello\\n' | sed 's/hello/bye/I'", "bye\n");
    check("yes | sed 3q", "y\ny\ny\n");
}

#[test]
fn sed_in_place_and_files() {
    let (out, code, k) = run("printf 'one\\ntwo\\n' > f.txt; sed -i.bak 's/one/1/' f.txt; cat f.txt; cat f.txt.bak; sed -n '/two/w out.txt' f.txt; cat out.txt");
    assert_eq!(code, 0, "{}", out);
    assert_eq!(out, "1\ntwo\none\ntwo\ntwo\n");
    assert!(k.vfs().is_file("/home/project/f.txt.bak"));
    let (out, code, _) = run("sed 's/a/b' x 2>&1; echo rc=$?");
    assert!(out.contains("rc=1"), "{} {}", out, code);
}

#[test]
fn text_utilities() {
    check("printf 'a\\nb\\nc\\n' | tac", "c\nb\na\n");
    check("printf 'a\\n\\nb\\n' | nl", "     1\ta\n       \n     2\tb\n");
    check("printf 'abcdefghij\\n' | fold -w 4", "abcd\nefgh\nij\n");
    check("printf 'a\\tb\\n' | expand -t 4", "a   b\n");
    check("printf '1\\n2\\n' > a; printf 'x\\ny\\n' > b; paste a b; paste -d, -s a", "1\tx\n2\ty\n1,2\n");
    check("printf 'a\\nb\\nc\\n' > a; printf 'b\\nc\\nd\\n' > b; comm a b", "a\n\t\tb\n\t\tc\n\td\n");
    check("printf 'a\\nb\\nc\\n' > a; printf 'b\\nc\\nd\\n' > b; comm -12 a b", "b\nc\n");
    check("printf '1 a\\n2 b\\n' > a; printf '1 x\\n3 y\\n' > b; join a b", "1 a x\n");
    check("printf 'hi\\n' | od -c", "0000000   h   i  \\n\n0000003\n");
    check(
        "printf 'hello\\n' | hexdump -C",
        "00000000  68 65 6c 6c 6f 0a                                 |hello.|\n00000006\n",
    );
    check("printf 'hello\\n' | xxd", "00000000: 6865 6c6c 6f0a                           hello.\n");
    check("printf 'hello\\n' | xxd -p", "68656c6c6f0a\n");
    check("printf 'hello\\n' | xxd -p | xxd -r -p", "hello\n");
    check("printf 'ab\\001\\002hello world\\n' | strings", "hello world\n");
    check("printf 'abc' > a; printf 'abd' > b; cmp a b; echo $?", "a b differ: byte 3, line 1\n1\n");
    check("expr 2 + 3 '*' 4; expr length hello; expr abc : 'a\\(.\\)'; expr 5 '>' 3", "14\n5\nb\n1\n");
    check("expr 1 - 1; echo $?", "0\n1\n");
    check("factor 12 17", "12: 2 2 3\n17: 17\n");
    check("printf 'a\\r\\nb\\r\\n' | dos2unix | od -c", "0000000   a  \\n   b  \\n\n0000004\n");
    check("printf 'hello\\n' | cksum", "3015617425 6\n");
    check("printf 'hello\\n' | crc32", "363a3020\n");
    check("printf 'abc' | sha512sum", "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f  -\n");
    check(
        "printf 'abc' > f; sha256sum f > s; sha256sum -c s; echo x > f; sha256sum -c s 2>/dev/null; echo $?",
        "f: OK\nf: FAILED\n1\n",
    );
    check("printf 'hello' | base32; printf 'hello' | base32 | base32 -d", "NBSWY3DP\nhello");
    check("echo 'a b b c' | tsort", "a\nb\nc\n");
    check("printf '%s\\n' one two three four | column -c 20", "one     three\ntwo     four\n");
    check("printf 'a 1\\nbbb 22\\n' | column -t", "a    1\nbbb  22\n");
    check("echo 'aaa bbb ccc ddd' | fmt -w 8", "aaa bbb\nccc ddd\n");
    check("shuf -i 1-5 | sort -n", "1\n2\n3\n4\n5\n");
}

#[test]
fn replaced_coreutils() {
    check("seq 3; seq -s, 1 3; seq -w 8 10; seq 1 0.5 2", "1\n2\n3\n1,2,3\n08\n09\n10\n1.0\n1.5\n2.0\n");
    check("seq 5 -1 3", "5\n4\n3\n");
    check("echo hello | tr a-z A-Z; echo 'aabbcc' | tr -s a-c; echo 'hello 123' | tr -d '[:digit:]'; echo 'a-b' | tr -c 'a-z\\n' _", "HELLO\nabc\nhello \na_b\n");
    check("printf 'b 2\\na 10\\nc 1\\n' | sort -k2 -n", "c 1\nb 2\na 10\n");
    check("printf 'x:3\\ny:1\\nz:2\\n' | sort -t: -k2,2nr", "x:3\nz:2\ny:1\n");
    check("printf '1K\\n2M\\n512\\n' | sort -h", "512\n1K\n2M\n");
    check("printf 'v1.10\\nv1.2\\nv1.9\\n' | sort -V", "v1.2\nv1.9\nv1.10\n");
    check("printf 'b\\na\\nb\\n' | sort -u", "a\nb\n");
    check("printf 'abcdef\\n' | cut -c 2-4; printf 'a:b:c\\n' | cut -d: -f2-; printf 'a:b:c\\n' | cut -d: -f2 --complement", "bcd\nb:c\na:c\n");
    check("seq 10 | head -n 3; seq 10 | head -n -8; printf 'abcdef' | head -c 3", "1\n2\n3\n1\n2\nabc");
    check("seq 10 | tail -n 2; seq 5 | tail -n +4; printf 'abcdef' | tail -c 2", "9\n10\n4\n5\nef");
    check("seq 3 > a; seq 2 > b; head -n 1 a b", "==> a <==\n1\n\n==> b <==\n1\n");
    check("printf 'a\\na\\nb\\nc\\nc\\n' | uniq -u; printf 'a\\nA\\n' | uniq -i -c", "b\n      2 a\n");
    check("printf 'a\\na\\nb\\n' | uniq -d", "a\n");
    check(
        "date -d @0 '+%Y-%m-%d %H:%M:%S %a %j'; date -u -d '2024-02-29 13:05' +%s",
        "1970-01-01 00:00:00 Thu 001\n1709211900\n",
    );
    check("printf 'abc' | md5sum", "900150983cd24fb0d6963f7d28e17f72  -\n");
}

#[test]
fn file_utilities() {
    check("truncate -s 10 f; wc -c < f; truncate -s -4 f; wc -c < f", "10\n6\n");
    check("d=$(mktemp -d); test -d $d && echo dir; f=$(mktemp); test -f $f && echo file; case $f in /tmp/tmp.*) echo ok;; esac", "dir\nfile\nok\n");
    check("echo hi > s; install -D -m 644 s a/b/t; cat a/b/t; stat -c 2>/dev/null; install -d x/y && test -d x/y && echo made", "hi\nmade\n");
    check("echo x > a; link a b; unlink a; cat b", "x\n");
    check("seq 5 > f; split -l 2 f p; cat pab; ls p*", "3\n4\npaa\npab\npac\n");
    check("df | head -n 1", "Filesystem     1K-blocks       Used  Available  Use% Mounted on\n");
}

#[test]
fn archives() {
    check("echo hello > f; gzip f; test -f f.gz && echo gz; gunzip f.gz; cat f", "gz\nhello\n");
    check("echo data | gzip | zcat", "data\n");
    check("echo keep > k; gzip -k k; ls k*", "k\nk.gz\n");
    check(
        "mkdir -p src/sub; echo a > src/a.txt; echo b > src/sub/b.txt; tar czf out.tgz src; rm -r src; tar tzf out.tgz; tar xzf out.tgz; cat src/sub/b.txt",
        "src/\nsrc/a.txt\nsrc/sub/\nsrc/sub/b.txt\nb\n",
    );
    check(
        "mkdir -p p/q; echo z > p/q/z; tar -cf a.tar p; mkdir o; tar -xf a.tar -C o --strip-components=1; cat o/q/z",
        "z\n",
    );
    check("echo hi > f; tar cf - f | tar xOf - f", "hi\n");
}

#[test]
fn system_utilities() {
    check("timeout 1 sleep 5; echo $?", "124\n");
    check("time true 2>/dev/null; echo ok", "ok\n");
    check("nice -n 5 echo hi; nohup echo there", "hi\nthere\n");
    check("cal 2 2024", "   February 2024\nSu Mo Tu We Th Fr Sa\n             1  2  3\n 4  5  6  7  8  9 10\n11 12 13 14 15 16 17\n18 19 20 21 22 23 24\n25 26 27 28 29\n");
    check("arch; getconf PAGESIZE; logname", "x86_64\n4096\nuser\n");
    check("tty; echo $?", "not a tty\n1\n");
    check(
        "sh -c 'pgrep -x sh' >/dev/null && echo found; pgrep -c nosuchproc; pkill nosuchproc; echo $?",
        "found\n0\n1\n",
    );
}

#[test]
fn awk_through_shell() {
    check("printf 'a 1\\nb 2\\nc 3\\n' | awk '{s+=$2} END{print s}'", "6\n");
    check("echo 'x:y:z' | awk -F: '{print $2, NF}'", "y 3\n");
    check("printf 'a\\nb\\na\\n' | awk '{c[$1]++} END{for(k in c) print k, c[k]}' | sort", "a 2\nb 1\n");
    check("awk 'BEGIN{printf \"%05.1f|%-3s|%x\\n\", 3.14159, \"ab\", 255}'", "003.1|ab |ff\n");
    check("echo hello world | awk '{gsub(/o/,\"0\"); print; print length($1)}'", "hell0 w0rld\n5\n");
    check("awk -v n=3 'BEGIN{for(i=1;i<=n;i++) printf i; print \"\"}'", "123\n");
    check("printf '1\\n2\\n3\\n4\\n' | awk 'NR==2,NR==3'", "2\n3\n");
    check("yes | awk 'NR==3{print NR; exit}'", "3\n");
    check("awk 'BEGIN{print 0.1+0.2, 1e6, 100000000, 2^10}'", "0.3 1000000 100000000 1024\n");
    check("printf 'b\\na\\n' | awk '{print | \"sort\"}'", "a\nb\n");
    check("awk 'BEGIN{x' 2>/dev/null; echo rc=$?", "rc=2\n");
}
