import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { file, get, mount, run, sh, withServer } from './_util.mjs';

const templates = new URL('../../../examples/demo/templates/', import.meta.url);
const tree = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { withFileTypes: true }).map((e) =>
      e.isDirectory() ? [e.name, { directory: tree(new URL(`${e.name}/`, dir)) }] : [e.name, file(readFileSync(new URL(e.name, dir), 'utf8'))],
    ),
  );

async function ok(page, script, ...expected) {
  const r = await sh(page, script);
  assert.equal(r.code, 0, `${script}\n${r.out}`);
  for (const text of expected) assert.ok(r.out.includes(text), `${script}\nexpected ${JSON.stringify(text)} in:\n${r.out}`);
  return r.out;
}

/** A zip archive of uncompressed files, which is what a jar is. */
function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const header = Buffer.alloc(26);
    header.writeUInt16LE(20, 0);
    header.writeUInt32LE(crc32(data), 10);
    header.writeUInt32LE(data.length, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt16LE(name.length, 22);
    parts.push(Buffer.from('PK\x03\x04'), header, Buffer.from(name), data);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), header, tail, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(Object.keys(files).length, 4);
  end.writeUInt16LE(Object.keys(files).length, 6);
  end.writeUInt32LE(index.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, index, Buffer.from('PK\x05\x06'), end]);
}

export const tests = [
  {
    name: 'source launcher: args, stdin, properties, files and exit codes',
    timeout: 90000,
    async fn(page) {
      await ok(page, 'java -version', 'java 25', 'TeaVM');
      await mount(page, {
        'Main.java': file(`import java.nio.file.*; import java.util.*;
          public class Main { public static void main(String[] args) throws Exception {
            var in = new Scanner(System.in);
            System.out.println(Util.greet(String.join(",", args)) + " " + System.getProperty("my.p") + " " + (in.nextInt() + in.nextInt()));
            Files.writeString(Path.of("out.txt"), "from java");
            System.err.println("to stderr");
            System.exit(3);
          } }`),
        'Util.java': file('class Util { static String greet(String s) { return "hi " + s; } }'),
        'Compact.java': file('void main() { String s = IO.readln("name? "); IO.println("hello " + s); }'),
        'Bytes.java': file(`class Bytes { public static void main(String[] a) throws Exception {
            byte[] b = new byte[16]; int n = System.in.read(b); System.out.println(n + new String(b, 0, n)); } }`),
      });
      const r = await sh(page, `printf '40\\n2\\n' | java -Dmy.p=yes Main.java a 'b c' 2>err.txt; code=$?; cat out.txt err.txt; exit $code`);
      assert.equal(r.code, 3, r.out);
      assert.match(r.out, /hi a,b c yes 42\nfrom javato stderr/);
      await ok(page, 'echo Ada | java Compact.java', 'name? hello Ada');
      await ok(page, `printf abcd | java Bytes.java`, '4abcd');
    },
  },
  {
    name: 'javac: packages, class path, jar, cache and errors',
    timeout: 90000,
    async fn(page) {
      await mount(page, {
        src: { directory: { app: { directory: {
          'Main.java': file('package app; public class Main { public static void main(String[] a) { System.out.println(new app.model.Point(1, 2) + " " + a.length); } }'),
          model: { directory: { 'Point.java': file('package app.model; public record Point(int x, int y) {}') } },
        } } } },
        'Bad.java': file('public class Bad {\n  int f() { return "x"; }\n  void g() { missing(); }\n}\n'),
        'Boom.java': file('class Boom {\n  static void f() { throw new IllegalStateException("boom"); }\n  public static void main(String[] a) {\n    f();\n  }\n}\n'),
      });
      await ok(page, 'javac -d out src/app/Main.java src/app/model/Point.java && ls out/app out/app/model', 'Main.class', 'Point.class');
      await ok(page, 'java -cp out app.Main x y', 'Point[x=1, y=2] 2');
      const warm = await page.evaluate(async () => {
        const t = performance.now();
        const r = await window.run('java', ['-cp', 'out', 'app.Main', 'z']);
        return { ...r, ms: performance.now() - t };
      });
      assert.match(warm.out, /y=2\] 1/);
      assert.ok(warm.ms < 1500, `a cached program took ${warm.ms} ms`);

      const read = (p) => page.evaluate(async (p) => [...(await window.wc.fs.readFile(p))], p).then((b) => Buffer.from(b));
      const jar = zip({
        'META-INF/MANIFEST.MF': Buffer.from('Manifest-Version: 1.0\r\nMain-Class: app.Main\r\n\r\n'),
        'app/Main.class': await read('out/app/Main.class'),
        'app/model/Point.class': await read('out/app/model/Point.class'),
      });
      await page.evaluate((b) => window.wc.fs.writeFile('app.jar', new Uint8Array(b)), [...jar]);
      await ok(page, 'java -jar app.jar', 'Point[x=1, y=2] 0');

      const bad = await sh(page, 'javac Bad.java');
      assert.equal(bad.code, 1);
      assert.match(bad.out, /Bad\.java:2: error: incompatible types: String cannot be converted to int\n.*\n\s+\^/);
      assert.match(bad.out, /Bad\.java:3: error: cannot find symbol/);
      assert.match(bad.out, /2 errors/);
      const boom = await sh(page, 'java Boom.java');
      assert.equal(boom.code, 1);
      assert.match(boom.out, /Exception in thread "main" java\.lang\.IllegalStateException: boom\n\tat Boom\.f\(Boom\.java:2\)\n\tat Boom\.main\(Boom\.java:4\)/);
      const missing = await sh(page, 'java Nope');
      assert.equal(missing.code, 1);
      assert.match(missing.out, /Could not find or load main class Nope/);
    },
  },
  {
    name: 'threads, sockets, HttpClient and child processes',
    timeout: 90000,
    async fn(page) {
      await mount(page, {
        'Main.java': file(`import com.sun.net.httpserver.HttpServer;
          import java.io.*; import java.net.*; import java.net.http.*; import java.util.*; import java.util.concurrent.*;
          public class Main {
            // TeaVM 0.17.0 resumed this in the early return.
            static int slow(byte[] b, int n) throws Exception { if (n == 0) return 0; Thread.sleep(2); return n; }
            public static void main(String[] args) throws Exception {
              byte[] b = new byte[7];
              System.out.println("slow " + slow(b, b.length));
              try (var pool = Executors.newFixedThreadPool(3)) {
                var fs = new ArrayList<Future<Integer>>();
                for (int i = 0; i < 6; i++) { int n = i; fs.add(pool.submit(() -> { Thread.sleep(10); return n * n; })); }
                int sum = 0; for (var f : fs) sum += f.get();
                System.out.println("sum " + sum);
              }
              try (var server = new ServerSocket(4000)) {
                Thread.ofVirtual().start(() -> { try (var s = server.accept()) { s.getInputStream().transferTo(s.getOutputStream()); } catch (IOException e) { e.printStackTrace(); } });
                try (var s = new Socket("localhost", 4000)) {
                  s.getOutputStream().write("echo me".getBytes()); s.shutdownOutput();
                  System.out.println(new String(s.getInputStream().readAllBytes()));
                }
              }
              var http = HttpServer.create(new InetSocketAddress(4001), 0);
              http.createContext("/", ex -> { ex.sendResponseHeaders(201, 0); try (var out = ex.getResponseBody()) { out.write(ex.getRequestMethod().getBytes()); ex.getRequestBody().transferTo(out); } });
              http.start();
              var req = HttpRequest.newBuilder(URI.create("http://localhost:4001/x")).POST(HttpRequest.BodyPublishers.ofString(" h\\u00e9")).build();
              var res = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString());
              System.out.println(res.statusCode() + " " + res.body());
              http.stop(0);
              var p = new ProcessBuilder("sh", "-c", "echo child; exit 5").start();
              System.out.println(new String(p.getInputStream().readAllBytes()).strip() + " " + p.waitFor());
            }
          }`),
      });
      await ok(page, 'java Main.java', 'slow 7', 'sum 55', 'echo me', '201 POST hé', 'child 5');
    },
  },
  {
    name: 'console starter',
    timeout: 60000,
    async fn(page) {
      await mount(page, tree(new URL('java/', templates)));
      await ok(page, 'java Main.java && cat books.csv', 'Hello from Java 25', '1984  Neuromancer', 'Dune,Frank Herbert,1965');
    },
  },
  {
    name: 'HttpServer starter: pages, forms and concurrent requests',
    timeout: 60000,
    async fn(page) {
      await mount(page, tree(new URL('java-http/', templates)));
      await withServer(page, 'java Main.java', 8080, async (url) => {
        const home = await get(page, url);
        assert.equal(home.status, 200);
        assert.match(home.text, /<h1>Hello from Java<\/h1>/);
        assert.match(home.text, /2 of 2 tasks/);
        const form = (body) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
        assert.match((await get(page, `${url}tasks`, form('title=%3Cb%3E+caf%C3%A9'))).text, /&lt;b&gt; café/);
        assert.match((await get(page, `${url}tasks`, form('toggle=1'))).text, /2 of 3 tasks/);
        const all = await Promise.all(['', 'style.css', 'nope', 'tasks', '', 'style.css'].map((p) => get(page, url + p)));
        assert.deepEqual(all.map((r) => r.status), [200, 200, 404, 405, 200, 200]);
        assert.match(all[1].text, /color-scheme/);
      });
    },
  },
  {
    name: 'Ctrl+C stops a server and frees its port',
    timeout: 60000,
    async fn(page) {
      await mount(page, tree(new URL('java-http/', templates)));
      const out = await page.evaluate(async () => {
        let text = '';
        const until = async (re, from = 0) => {
          for (let i = 0; i < 400 && !re.test(text.slice(from)); i++) await new Promise((r) => setTimeout(r, 50));
          if (!re.test(text.slice(from))) throw new Error(`no ${re} in:\n${text}`);
        };
        const proc = await window.wc.spawn('jsh', [], { terminal: { cols: 80, rows: 24 } });
        proc.output.pipeTo(new WritableStream({ write: (d) => void (text += d) }));
        const input = proc.input.getWriter();
        for (let i = 0; i < 2; i++) {
          const from = text.length;
          await input.write('java Main.java\r');
          await until(/Listening on/, from);
          await input.write('\x03');
          await new Promise((r) => setTimeout(r, 300));
          await input.write('echo stopped-$((40+2))\r');
          await until(/stopped-42/, from);
        }
        proc.kill();
        return text;
      });
      assert.ok(!out.includes('Address already in use'), out);
    },
  },
  {
    name: 'resources in directories and jars, missing classes, relative paths',
    timeout: 60000,
    async fn(page) {
      await mount(page, {
        res: { directory: { 'a.txt': file('from a directory') } },
        'Main.java': file(`import java.nio.file.*; import java.util.*;
          public class Main {
            static String read(String name) throws Exception {
              try (var in = Main.class.getResourceAsStream(name)) { return in == null ? "none" : new String(in.readAllBytes()); }
            }
            public static void main(String[] args) throws Exception {
              System.out.println(read("/a.txt") + "|" + read("/b/c.txt") + "|" + read("/nope"));
              System.out.println(Path.of("a/./b/../c").normalize() + " " + Path.of("a/../../x").normalize());
              Files.createDirectories(Path.of("d")); Files.createDirectories(Path.of("d"));
              System.out.println(new java.lang.ref.ReferenceQueue<String>().poll() + " " + java.time.Duration.ofMinutes(2).toSeconds());
            }
          }`),
      });
      await page.evaluate((b) => window.wc.fs.writeFile('r.jar', new Uint8Array(b)), [...zip({ 'b/c.txt': Buffer.from('from a jar') })]);
      await ok(page, 'java -cp res:r.jar Main.java', 'from a directory|from a jar|none', 'a/c ../x', 'null 120');

      // A library with an optional dependency links; using what is missing is an error at that point.
      await mount(page, {
        'Opt.java': file('class Opt { static void use() { Gone.hi(); } }'),
        'Gone.java': file('class Gone { static void hi() {} }'),
        'App.java': file('class App { public static void main(String[] a) { System.out.println("started"); if (a.length > 0) Opt.use(); } }'),
      });
      await ok(page, 'javac -d out App.java Opt.java Gone.java && rm out/Gone.class && java -cp out App', 'started');
      const r = await sh(page, 'java -cp out App x');
      assert.equal(r.code, 1);
      assert.match(r.out, /started\n.*NoClassDefFoundError.*Gone/);
    },
  },
  {
    name: 'JSON API starter with a library from Maven Central',
    timeout: 90000,
    async fn(page) {
      await mount(page, tree(new URL('java-rest/', templates)));
      await withServer(page, 'java Libs.java && java -cp "lib/*" Main.java', 8080, async (url) => {
        const api = async (method, path = '', body) => {
          const r = await get(page, `${url}api/books${path}`, { method, body });
          return [r.status, JSON.parse(r.text)];
        };
        assert.equal((await api('GET'))[1].length, 3);
        assert.deepEqual(await api('POST', '', '{"title":" Dune é ","author":"Herbert"}'), [201, { id: 4, title: 'Dune é', author: 'Herbert', read: false }]);
        assert.equal((await api('PUT', '/4', '{"read":true}'))[1].read, true);
        assert.equal((await api('DELETE', '/1'))[0], 200);
        assert.equal((await api('GET', '/1'))[0], 404);
        assert.equal((await api('POST', '', '{"title":'))[0], 400);
        assert.equal((await api('POST', '', '{"title":"x"}'))[0], 400);
        assert.equal((await api('PATCH', '/2'))[0], 400);
        assert.equal((await get(page, `${url}..%2fbooks.json`)).status, 404);
        await ok(page, 'cat books.json', '"Dune é"');
      });
    },
  },
  {
    name: 'Markdown starter: libraries, links and edits',
    timeout: 90000,
    async fn(page) {
      await mount(page, tree(new URL('java-markdown/', templates)));
      await withServer(page, 'java Libs.java && java -cp "lib/*" Main.java', 8080, async (url) => {
        assert.match((await get(page, url)).text, /<h1>Field notes<\/h1>[\s\S]*<strong>Markdown files<\/strong>/);
        assert.match((await get(page, `${url}syntax`)).text, /aria-current="page">Syntax<[\s\S]*<td align="right">2<\/td>/);
        assert.equal((await get(page, `${url}nope`)).status, 404);
        await page.evaluate(() => window.wc.fs.writeFile('content/new.md', '# Fresh & new\n\n&copy; <b>x</b>\n'));
        const fresh = await get(page, `${url}new`);
        assert.match(fresh.text, /<title>Fresh &amp; new<\/title>/);
        assert.match(fresh.text, /© <b>x<\/b>/);
      });
    },
  },
  {
    name: 'chat starter: server-sent events to several visitors',
    timeout: 60000,
    async fn(page) {
      await mount(page, tree(new URL('java-chat/', templates)));
      await withServer(page, 'java Main.java', 8080, async (url) => {
        const seen = await page.evaluate(async (url) => {
          const visit = async () => {
            const stop = new AbortController();
            const r = await fetch(`${url}events`, { signal: stop.signal });
            const v = { text: '', type: r.headers.get('content-type'), stop };
            r.body.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({ write: (d) => void (v.text += d) })).catch(() => {});
            return v;
          };
          const until = async (v, re) => {
            for (let i = 0; i < 200 && !re.test(v.text); i++) await new Promise((r) => setTimeout(r, 50));
            if (!re.test(v.text)) throw new Error(`no ${re} in ${v.text}`);
          };
          const say = (body) => fetch(`${url}messages`, { method: 'POST', body }).then((r) => r.status);
          const [a, b] = [await visit(), await visit()];
          const status = [await say('ann: hi é'), await say('')];
          await until(a, /data: ann: hi é\n\n/);
          await until(b, /data: ann: hi é\n\n/);
          await say('ann: /who');
          await until(a, /bot: 2 connected/);
          b.stop.abort();
          // The server notices when it writes to a visitor that left.
          for (let i = 0; i < 20 && !/bot: 1 connected/.test(a.text); i++) {
            await say('ann: /who');
            await new Promise((r) => setTimeout(r, 600));
          }
          return { type: a.type, status, left: /bot: 1 connected/.test(a.text) };
        }, url);
        assert.deepEqual(seen, { type: 'text/event-stream', status: [204, 400], left: true });
      });
    },
  },
];
