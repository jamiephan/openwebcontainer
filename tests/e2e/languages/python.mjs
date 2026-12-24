// End-to-end tests of @openwebcontainer/python.
//   node tests/e2e/run.mjs --languages --only "python:"
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { file, get, mount, run, sh, withServer } from './_util.mjs';

/** Run a Python program from a file in its own directory; fails unless it exits with `code`. */
async function py(page, source, { code = 0, args = '', cwd = 'py' } = {}) {
  await page.evaluate((d) => window.wc.fs.mkdir(d, { recursive: true }), cwd);
  await mount(page, { 'main.py': file(source) }, cwd);
  const r = await sh(page, `cd ${cwd} && python main.py ${args}`);
  assert.equal(r.code, code, r.out);
  return r.out.replace(/\r\n/g, '\n');
}

/** A demo template as a FileSystemTree. */
function template(key) {
  const dir = new URL(`../../../examples/demo/templates/${key}/`, import.meta.url);
  const tree = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = `${e.parentPath}/${e.name}`.replace(/\/+/g, '/').slice(dir.pathname.length).split('/');
    let at = tree;
    for (const d of path.slice(0, -1)) at = (at[d] ??= { directory: {} }).directory;
    at[path.at(-1)] = file(readFileSync(`${e.parentPath}/${e.name}`, 'utf8'));
  }
  return tree;
}

const install = async (page, packages) => {
  const r = await sh(page, `pip install ${packages}`);
  assert.equal(r.code, 0, r.out);
  return r.out;
};

/** Text of a page rendered in an iframe, once it contains `expect`. */
const rendered = (page, url, expect) =>
  page.evaluate(
    async ([url, expect]) => {
      const frame = document.body.appendChild(Object.assign(document.createElement('iframe'), { src: url }));
      const text = () => frame.contentDocument?.body?.innerText ?? '';
      for (let i = 0; i < 150 && !text().includes(expect); i++) await new Promise((r) => setTimeout(r, 100));
      const result = text();
      frame.remove();
      return result;
    },
    [url, expect],
  );

/** Type into a program in a terminal: `steps` are [text to wait for, input to send]. */
const terminal = (page, command, args, steps) =>
  page.evaluate(
    async ([command, args, steps]) => {
      const p = await window.wc.spawn(command, args, { terminal: { cols: 80, rows: 24 } });
      let out = '';
      p.output.pipeTo(new WritableStream({ write: (d) => void (out += d) }));
      const w = p.input.getWriter();
      let exited = false;
      p.exit.then(() => (exited = true));
      for (const [wait, input] of steps) {
        const t0 = Date.now();
        while (!out.includes(wait)) {
          if (exited || Date.now() - t0 > 20000) throw new Error(`no ${JSON.stringify(wait)} in ${JSON.stringify(out)}`);
          await new Promise((r) => setTimeout(r, 30));
        }
        await w.write(input);
      }
      return { code: await p.exit, out };
    },
    [command, args, steps],
  );

export const tests = [
  {
    name: 'command line: -c, -m, script arguments, stdin, exit codes, tracebacks',
    timeout: 90000,
    async fn(page) {
      assert.match((await run(page, 'python', ['--version'])).out, /^Python 3\.14\.\d+\s*$/);
      assert.equal((await run(page, 'python3', ['-c', 'import sys; print(sys.argv[1:], 6 * 7)', 'a', 'b c'])).out.trim(), "['a', 'b c'] 42");
      assert.equal((await run(page, 'python', ['-c', 'import sys; sys.exit(3)'])).code, 3);
      assert.equal((await run(page, 'python', ['--nonsense'])).code, 2);
      assert.equal((await sh(page, `echo '{"b": [1, 2]}' | python -m json.tool --compact`)).out.trim(), '{"b":[1,2]}');
      assert.equal((await sh(page, `echo 'print(input()[::-1])' > rev.py; echo hello | python rev.py; echo 'print("piped")' | python -`)).out.trim().replace(/\r/g, ''), 'olleh\npiped');
      const r = await sh(page, `python -c 'import atexit; atexit.register(print, "bye"); print("out"); 1/0' 2> err.txt; echo "code $?"; cat err.txt >&2`);
      assert.match(r.out, /^out\r?\nbye\r?\ncode 1\r?\nTraceback[\s\S]*ZeroDivisionError: division by zero/);
      const head = await sh(page, `python -c 'while True: print("y" * 60)' | head -n 2`);
      assert.match(head.out, /^y{60}\r?\ny{60}\r?\n/);
    },
  },
  {
    name: 'files are the container\'s files',
    timeout: 60000,
    async fn(page) {
      await mount(page, { 'data.txt': file('from JavaScript') }, '/home/project');
      const out = await py(
        page,
        `
import os, pathlib, shutil, sqlite3, tempfile, stat
assert os.getcwd() == "/home/project/py"
root = pathlib.Path("..")
print((root / "data.txt").read_text())
pathlib.Path("made/by/python").mkdir(parents=True)
pathlib.Path("made/by/python/x.txt").write_text("from Python")
with open("made/log", "w+") as f:
    f.write("abc"); f.seek(1); f.write("X"); f.seek(0); assert f.read() == "aXc"; f.truncate(2)
with open("made/log", "a") as f: f.write("!")
assert open("made/log").read() == "aX!"
os.rename("made/by", "made/renamed")
assert sorted(p.name for p in pathlib.Path("made").rglob("*")) == ["log", "python", "renamed", "x.txt"]
os.symlink("renamed", "made/link"); assert os.readlink("made/link") == "renamed"
assert open("made/link/python/x.txt").read() == "from Python"
os.chmod("made/log", 0o755); assert stat.S_IMODE(os.stat("made/log").st_mode) == 0o755
shutil.copytree("made/renamed", "made/copy"); shutil.rmtree("made/copy"); assert not os.path.exists("made/copy")
try: open("missing"); raise SystemExit("opened")
except FileNotFoundError as e: assert e.filename == "missing"
try: open("made/log", "x"); raise SystemExit("created")
except FileExistsError: pass
with tempfile.TemporaryFile("w+") as f: f.write("unnamed" * 2000); f.seek(7); assert f.read(7) == "unnamed"; f.truncate(3); f.seek(0); assert f.read() == "unn"
with tempfile.TemporaryDirectory() as d: assert d.startswith("/tmp/")
db = sqlite3.connect("made/test.db"); db.execute("create table t(x)"); db.executemany("insert into t values(?)", [(1,), (2,)]); db.commit(); db.close()
print(sqlite3.connect("made/test.db").execute("select sum(x) from t").fetchone())
import subprocess
subprocess.run("rm -r made/renamed && echo other > made/renamed", shell=True, check=True)
assert open("made/renamed").read() == "other\\n"
`,
      );
      assert.equal(out, 'from JavaScript\n(3,)\n');
      assert.equal(await page.evaluate(() => window.wc.fs.readFile('py/made/log', 'utf-8')), 'aX!');
      const mod = await sh(page, 'mkdir -p py/pkg && echo "NAME = __file__" > py/pkg/__init__.py && cd py && python -c "import pkg; print(pkg.NAME)" && ls pkg/__pycache__');
      assert.match(mod.out, /\/home\/project\/py\/pkg\/__init__\.py\s+__init__\.cpython-314\.pyc/);
    },
  },
  {
    name: 'subprocess and os',
    timeout: 60000,
    async fn(page) {
      const out = await py(
        page,
        `
import os, signal, subprocess, sys, time
run = subprocess.run
assert run(["echo", "hi"], capture_output=True, text=True).stdout == "hi\\n"
assert run("echo out; echo err >&2; exit 3", shell=True, capture_output=True).returncode == 3
assert run(["cat"], input=b"data", capture_output=True).stdout == b"data"
try: subprocess.check_call(["false"]); raise SystemExit("no error")
except subprocess.CalledProcessError as e: assert e.returncode == 1
try: run(["no-such-program"]); raise SystemExit("found")
except FileNotFoundError as e: assert e.filename == "no-such-program"
try: run(["sleep", "5"], timeout=0.2); raise SystemExit("no timeout")
except subprocess.TimeoutExpired: pass
p = subprocess.Popen(["node", "-e", "setInterval(() => console.log('tick'), 20)"], stdout=subprocess.PIPE, text=True)
assert [p.stdout.readline() for _ in range(3)] == ["tick\\n"] * 3
assert p.poll() is None
p.terminate(); assert p.wait() == -signal.SIGTERM
p = subprocess.Popen(["cat"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
for word in "one", "two":
    p.stdin.write(word + "\\n"); assert p.stdout.readline() == word + "\\n"
p.stdin.close(); assert p.wait() == 0
a = subprocess.Popen(["echo", "x y z"], stdout=subprocess.PIPE)
b = subprocess.Popen(["wc", "-w"], stdin=a.stdout, stdout=subprocess.PIPE, text=True)
a.stdout.close(); assert b.communicate()[0].strip() == "3"
child = run([sys.executable, "-c", "import os, sys; print(os.environ['X'], os.getcwd(), sys.stdin.read())"], input="in", env={**os.environ, "X": "1"}, cwd="/tmp", capture_output=True, text=True)
assert child.stdout == "1 /tmp in\\n", child
big = run([sys.executable, "-c", "print('z' * 3000000)"], capture_output=True).stdout; assert len(big) == 3000001
with open("log", "w") as f:
    print("one", file=f, flush=True); run(["echo", "two"], stdout=f); print("three", file=f)
assert open("log").read() == "one\\ntwo\\nthree\\n"
assert os.system("exit 2") == 512
assert os.popen("echo popen").read() == "popen\\n"
t = time.time(); time.sleep(0.2); assert 0.18 < time.time() - t < 1
print("inherited:", flush=True); run(["echo", "stdout"])
`,
      );
      assert.equal(out, 'inherited:\nstdout\n');
    },
  },
  {
    name: 'sockets, asyncio, selectors, threads',
    timeout: 60000,
    async fn(page) {
      const out = await py(
        page,
        `
import asyncio, select, socket, threading
from concurrent.futures import ThreadPoolExecutor
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 0)); s.listen(); port = s.getsockname()[1]
try: socket.socket().bind(("", port)); raise SystemExit("bound twice")
except OSError as e: assert "in use" in str(e)
c = socket.create_connection(("localhost", port)); a, _ = s.accept()
assert select.select([a], [], [], 0) == ([], [], [])
c.sendall(b"hello"); assert select.select([a, c], [], [], 1)[0] == [a]
assert a.recv(3) == b"hel" and a.makefile("rb").read(2) == b"lo"
a.settimeout(0.1)
try: a.recv(1); raise SystemExit("received")
except TimeoutError: pass
c.shutdown(socket.SHUT_WR); assert a.recv(1) == b""; a.sendall(b"end"); a.close(); assert c.recv(9) == b"end"
try: socket.create_connection(("localhost", 1)); raise SystemExit("connected")
except ConnectionRefusedError: pass

async def main():
    async def handle(r, w):
        w.write((await r.readline()).upper()); await w.drain(); w.close()
    server = await asyncio.start_server(handle, "localhost", 0)
    async def client(i):
        r, w = await asyncio.open_connection(*server.sockets[0].getsockname()[:2])
        w.write(b"msg %d\\n" % i); return await r.read()
    print(await asyncio.gather(*map(client, range(3))))
    print(await asyncio.to_thread(lambda: "ran"), await asyncio.wait_for(asyncio.sleep(0.05, "slept"), 1))
    p = await asyncio.create_subprocess_exec("echo", "async child", stdout=asyncio.subprocess.PIPE)
    print((await p.communicate())[0], p.returncode)
asyncio.run(main())
with ThreadPoolExecutor() as pool: print(list(pool.map(abs, [-1, 2])))
try: threading.Thread(target=print).start()
except RuntimeError as e: print(e)
`,
      );
      assert.equal(out, `[b'MSG 0\\n', b'MSG 1\\n', b'MSG 2\\n']\nran slept\nb'async child\\n' 0\n[1, 2]\ncan't start new thread: Python in the browser has a single thread\n`);
    },
  },
  {
    name: 'http.server and urllib, inside and outside the container',
    timeout: 60000,
    async fn(page, base) {
      await mount(page, { 'index.html': file('<h1>static</h1>') }, '/home/project/site');
      await withServer(page, 'cd site && python -m http.server 8123', 8123, async (url) => {
        assert.deepEqual(await get(page, url), { status: 200, text: '<h1>static</h1>' });
        assert.equal((await get(page, `${url}nope`)).status, 404);
        const r = await run(page, 'python', ['-c', 'import urllib.request as u; print(u.urlopen("http://localhost:8123/").read())']);
        assert.match(r.out, /b'<h1>static<\/h1>'/, r.out);
      });
      const r = await run(page, 'python', ['-c', `
import json, urllib.request, urllib.error
with urllib.request.urlopen("https://pypi.org/pypi/six/json") as r: print(r.status, json.load(r)["info"]["name"])
try: urllib.request.urlopen("https://pypi.org/pypi/no-such-package-xyz/json")
except urllib.error.HTTPError as e: print(e.code)
`]);
      assert.equal(r.out.replace(/\r/g, ''), '200 six\n404\n');
    },
  },
  {
    name: 'terminal: input(), REPL, Ctrl+C',
    timeout: 60000,
    async fn(page) {
      const r = await terminal(page, 'python', ['-c', 'import sys; print("hi", input("name? "), sys.stdin.isatty())'], [['name? ', 'Ada\r']]);
      assert.equal(r.code, 0);
      assert.match(r.out, /hi Ada True/);
      const repl = await terminal(page, 'python', [], [['>>> ', 'x = 20 + 1\r'], ['>>> ', 'print("answer", x * 2)\r'], ['answer 42', 'exit()\r']]);
      assert.equal(repl.code, 0, repl.out);
      const loop = await terminal(page, 'jsh', [], [['', 'python -c "print(1); [0 for _ in iter(int, 1)]"\r'], ['\n1', '\x03'], ['^C', 'echo status $?\r'], ['status 130', 'exit\r']]);
      assert.equal(loop.code, 0, loop.out);
    },
  },
  {
    name: 'unittest',
    timeout: 60000,
    async fn(page) {
      await mount(page, { 'test_sum.py': file('import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(sum([1, 2]), 3)\n\n    def test_bad(self):\n        self.assertEqual(1, 2)\n') }, '/home/project/ut');
      const r = await sh(page, 'cd ut && python -m unittest');
      assert.equal(r.code, 1);
      assert.match(r.out, /AssertionError: 1 != 2[\s\S]*Ran 2 tests[\s\S]*FAILED \(failures=1\)/);
      assert.equal((await sh(page, 'cd ut && python -m unittest -k test_ok')).code, 0);
    },
  },
  {
    name: 'pip install, list, freeze, uninstall; requests; numpy',
    timeout: 180000,
    async fn(page) {
      await mount(page, { 'requirements.txt': file('requests\nnumpy  # native code\n') }, '/home/project');
      const out = await install(page, '-r requirements.txt');
      assert.match(out, /Successfully installed .*numpy-\d[\s\S]*requests-\d/);
      assert.match((await sh(page, 'pip list')).out, /numpy +\d[\s\S]*requests +\d/);
      const r = await run(page, 'python', ['-c', 'import numpy as np, requests\nprint(np.linalg.inv(np.eye(2) * 4).sum(), requests.get("https://pypi.org/simple/six/").status_code)']);
      assert.equal(r.out.trim(), '0.5 200', r.out);
      assert.match((await sh(page, 'python -m pip uninstall -y requests')).out, /Successfully uninstalled requests/);
      const freeze = (await sh(page, 'pip freeze')).out;
      assert.match(freeze, /numpy==/);
      assert.doesNotMatch(freeze, /requests==/);
      const missing = await sh(page, 'pip install no-such-package-xyz');
      assert.equal(missing.code, 1);
      assert.match(missing.out, /No matching distribution found/);
    },
  },
  {
    name: 'what a browser cannot do fails with the reason',
    timeout: 60000,
    async fn(page) {
      const fails = async (code, reason) => {
        const r = await sh(page, `python -c '${code}' 2>&1`);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, reason);
      };
      await fails('import threading; threading.Thread(target=print).start()', /RuntimeError: can't start new thread: .*single thread/);
      await fails('import multiprocessing as m; m.Process(target=print).start()', /NotImplementedError: multiprocessing can't start processes/);
      await fails('import os; os.fork()', /fork\(\) is not available in the browser; use subprocess/);
      const remote = 'import socket; s = socket.create_connection(("example.com", 5432)); ';
      await fails(`${remote}s.sendall(b"\\0" * 20); s.recv(1)`, /example\.com:5432: only HTTP and HTTPS[\s\S]*ConnectionResetError/);
      await fails(`${remote}s.recv(1)`, /only HTTP and HTTPS[\s\S]*TimeoutError/);
    },
  },
  {
    name: 'key derivation and time zones',
    timeout: 60000,
    async fn(page) {
      // Expected values: RFC 6070 and RFC 7914, and a hash that only the fallback handles
      const out = await py(page, `
import hashlib
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones
print(hashlib.pbkdf2_hmac("sha1", b"password", b"salt", 4096).hex())
print(hashlib.scrypt(b"password", salt=b"NaCl", n=1024, r=8, p=16).hex()[:32])
print(hashlib.pbkdf2_hmac("sha3_256", b"x", b"y", 1000, 20).hex())
print(datetime(2026, 7, 1, tzinfo=ZoneInfo("Europe/Vienna")).isoformat(), len(available_timezones()) > 400)
try: ZoneInfo("No/Zone")
except ZoneInfoNotFoundError: print("not found")
`);
      assert.deepEqual(out.trim().split('\n'), [
        '4b007901b765489abead49d926f721d065a429c1',
        'fdbabe1c9d3472007856e7190d01e9fe',
        '6c5acb993c6ff1e873f4ab4208e5fb241bf18d2a',
        '2026-07-01T00:00:00+02:00 True',
        'not found',
      ]);
    },
  },
  {
    name: 'template: Django: forms, sessions, admin, reloader',
    timeout: 180000,
    async fn(page) {
      const dir = '/home/project/tpl-django';
      await mount(page, template('django'), dir);
      await install(page, '-r tpl-django/requirements.txt');
      await withServer(page, 'cd tpl-django && python manage.py migrate && python manage.py runserver', 8000, async (url) => {
        const form = (path, fields) =>
          page.evaluate(
            async ([url, fields]) => {
              const text = await (await fetch(url)).text();
              const token = /name="csrfmiddlewaretoken" value="(\w+)"/.exec(text)[1];
              const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ csrfmiddlewaretoken: token, ...fields }) });
              return { status: r.status, text: await r.text() };
            },
            [url + path, fields],
          );
        assert.match(await rendered(page, url, 'Night train'), /221\.65/);
        const added = await form('', { description: 'Coffee beans', amount: '12.5', category: 'food', date: '2026-01-02' });
        assert.match(added.text, /Added Coffee beans\.[\s\S]*234\.15/);
        const forged = await get(page, url, { method: 'POST', body: '' });
        assert.equal(forged.status, 403);

        const user = await sh(page, `cd tpl-django && DJANGO_SUPERUSER_PASSWORD=pw python manage.py createsuperuser --noinput --username admin --email a@example.com`);
        assert.equal(user.code, 0, user.out);
        assert.match((await form('admin/login/?next=/admin/', { username: 'admin', password: 'pw' })).text, /Site administration/);
        assert.match((await get(page, `${url}admin/expenses/expense/`)).text, /Coffee beans/);

        // A syntax error stops the server; fixing it starts it again.
        await sh(page, `cd tpl-django && cp config/urls.py ok.txt && echo 'x = (' >> config/urls.py`);
        const waitFor = async (what) => {
          for (let i = 0; i < 60 && !(await what()); i++) await new Promise((r) => setTimeout(r, 500));
          assert.ok(await what());
        };
        await waitFor(() => page.evaluate(() => window.__srv.out.includes('was never closed')));
        await sh(page, 'cd tpl-django && cp ok.txt config/urls.py');
        await waitFor(async () => (await get(page, url)).status === 200);
        const tests = await sh(page, 'cd tpl-django && python manage.py test');
        assert.equal(tests.code, 0, tests.out);
      });
    },
  },
  {
    name: 'template: Streamlit: widgets rerun the script',
    timeout: 240000,
    async fn(page) {
      await mount(page, template('streamlit'), '/home/project/tpl-streamlit');
      await install(page, '-r tpl-streamlit/requirements.txt');
      await withServer(page, 'cd tpl-streamlit && streamlit run app.py', 8501, async (url) => {
        const result = await page.evaluate(async (url) => {
          const frame = document.body.appendChild(Object.assign(document.createElement('iframe'), { src: url, width: 1200, height: 900 }));
          const until = async (find) => {
            for (let i = 0; i < 600; i++) {
              const found = frame.contentDocument?.body && find(frame.contentDocument);
              if (found) return found;
              await new Promise((r) => setTimeout(r, 100));
            }
            throw new Error(`timeout: ${find}\n${frame.contentDocument?.body?.innerText}`);
          };
          const metric = (d) => d.querySelector('[data-testid=stMetricValue]')?.innerText.trim();
          await until((d) => metric(d) === '333' && d.querySelector('[data-testid=stVegaLiteChart]'));
          (await until((d) => d.querySelector('[data-testid=stExpander] summary'))).click();
          const input = await until((d) => d.querySelector('[data-testid=stMultiSelect] input'));
          input.focus();
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', keyCode: 8, bubbles: true }));
          await until((d) => metric(d) && metric(d) !== '333');
          const value = metric(frame.contentDocument);
          frame.remove();
          return value;
        }, url);
        assert.equal(result, '214'); // without the last species, Gentoo
      });
    },
  },
  {
    name: 'template: plain Python',
    timeout: 60000,
    async fn(page) {
      await mount(page, template('python'), '/home/project/tpl-python');
      const r = await sh(page, 'cd tpl-python && python main.py');
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /8 books, 4\.12 stars on average/);
      assert.match((await sh(page, 'cd tpl-python && python main.py --since 2000')).out, /3 books/);
    },
  },
  {
    name: 'template: Flask, with its reloader',
    timeout: 180000,
    async fn(page) {
      await mount(page, template('flask'), '/home/project/tpl-flask');
      await install(page, '-r tpl-flask/requirements.txt');
      await withServer(page, 'cd tpl-flask && python app.py', 5000, async (url) => {
        assert.match(await rendered(page, url, 'Hello from Flask'), /1 of 3 tasks done/);
        const r = await get(page, `${url}tasks`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'text=From+a+test' });
        assert.match(r.text, /From a test/);
        await sh(page, `cd tpl-flask && echo '
@app.get("/new")
def new():
    return "reloaded"' > new.txt && sed -i '/^if __name__/,$d' app.py && cat new.txt >> app.py && printf '\\nif __name__ == "__main__":\\n    app.run(debug=True)\\n' >> app.py`);
        let last;
        for (let i = 0; i < 60 && last?.text !== 'reloaded'; i++) {
          await new Promise((r) => setTimeout(r, 500));
          last = await get(page, `${url}new`);
        }
        assert.equal(last.text, 'reloaded');
      });
    },
  },
  {
    name: 'template: FastAPI',
    timeout: 180000,
    async fn(page) {
      await mount(page, template('fastapi'), '/home/project/tpl-fastapi');
      await install(page, '-r tpl-fastapi/requirements.txt');
      await withServer(page, 'cd tpl-fastapi && uvicorn main:app --port 8000', 8000, async (url) => {
        assert.match(await rendered(page, url, 'Monstera'), /Plant shelf[\s\S]*Monstera[\s\S]*Snake plant/);
        const add = (body) => get(page, `${url}plants`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.deepEqual(await add({ name: 'Fern', water_every: 3 }), { status: 201, text: '{"3":{"name":"Fern","water_every":3}}' });
        assert.equal((await add({ name: 'Fern', water_every: 0 })).status, 422);
        assert.match((await get(page, `${url}openapi.json`)).text, /"title":"Plant shelf"/);
      });
      // Plain functions, which run in a thread elsewhere
      await mount(page, { 'sync.py': file('from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/")\ndef root():\n    return {"sync": True}\n') }, '/home/project/tpl-fastapi');
      await withServer(page, 'cd tpl-fastapi && python -m uvicorn sync:app --port 8001', 8001, async (url) => {
        assert.equal((await get(page, url)).text, '{"sync":true}');
      });
    },
  },
];
