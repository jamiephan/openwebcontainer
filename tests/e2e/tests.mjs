import assert from 'node:assert/strict';

const run = (page, cmd, args = [], opts = {}) => page.evaluate(([c, a, o]) => window.run(c, a, o), [cmd, args, opts]);
const sh = (page, script, opts) => run(page, 'jsh', ['-c', script], opts);
const mount = (page, tree, mountPoint) => page.evaluate(([t, m]) => window.wc.mount(t, m ? { mountPoint: m } : undefined), [tree, mountPoint]);
const file = (contents) => ({ file: { contents } });

export const tests = [
  {
    name: 'node -e prints',
    async fn(page) {
      const r = await run(page, 'node', ['-e', 'console.log(1 + 1, process.version, typeof require)']);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^2 v20\.\d+\.\d+ function/);
    },
  },
  {
    name: 'fs API: mount, readFile, readdir, writeFile, rm, export',
    async fn(page) {
      await mount(page, { 'a.txt': file('hello'), dir: { directory: { 'b.json': file('{"x":1}') } }, bin: { file: { contents: [0, 1, 2, 255] } } });
      const r = await page.evaluate(async () => {
        const fs = window.wc.fs;
        const a = await fs.readFile('a.txt', 'utf-8');
        const list = await fs.readdir('.', { withFileTypes: true });
        await fs.writeFile('dir/c.txt', 'new');
        const c = await fs.readFile('/home/project/dir/c.txt', 'utf-8');
        await fs.rm('dir', { recursive: true });
        let gone = false;
        try {
          await fs.readFile('dir/c.txt');
        } catch (e) {
          gone = e.code === 'ENOENT';
        }
        const bin = await fs.readFile('bin');
        const tree = await window.wc.export('.', { format: 'json' });
        return { a, list: list.map((d) => [d.name, d.isDirectory()]), c, gone, bin: [...bin], treeKeys: Object.keys(tree).sort(), binIsBytes: tree.bin.file.contents instanceof Uint8Array };
      });
      assert.equal(r.a, 'hello');
      assert.deepEqual(r.list.find((x) => x[0] === 'dir'), ['dir', true]);
      assert.equal(r.c, 'new');
      assert.ok(r.gone);
      assert.deepEqual(r.bin, [0, 1, 2, 255]);
      assert.ok(r.treeKeys.includes('a.txt') && r.binIsBytes);
    },
  },
  {
    name: 'CommonJS: require local modules, JSON, builtins, require.resolve, errors',
    async fn(page) {
      await mount(page, {
        cjs: {
          directory: {
            'main.js': file(`
              const lib = require('./lib');
              const data = require('./data.json');
              const path = require('node:path');
              const { EventEmitter } = require('events');
              console.log(lib.add(2, 3), data.name, path.join('/a', '../b'), typeof EventEmitter);
              console.log(require.resolve('./lib').endsWith('/cjs/lib/index.js'), module.id, require.main === module);
              try { require('./missing') } catch (e) { console.log(e.code) }
              console.log(__filename, __dirname);
            `),
            lib: { directory: { 'index.js': file('exports.add = (a, b) => a + b;') } },
            'data.json': file('{"name":"owc"}'),
          },
        },
      });
      const r = await run(page, 'node', ['cjs/main.js']);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, '5 owc /b function\ntrue . true\nMODULE_NOT_FOUND\n/home/project/cjs/main.js /home/project/cjs\n');
    },
  },
  {
    name: 'ESM: live bindings, cycles, TLA, import.meta, dynamic import, CJS interop, builtin named imports',
    async fn(page) {
      await mount(page, {
        esm: {
          directory: {
            'package.json': file('{"type":"module"}'),
            'main.js': file(`
              import { count, inc } from './counter.js';
              import { readFileSync } from 'node:fs';
              import def, { named } from './legacy.cjs';
              import { a } from './cycle-a.js';
              import { fileURLToPath } from 'node:url';
              inc(); inc();
              const dyn = await import('./dyn.js');
              await new Promise((r) => setTimeout(r, 5));
              console.log(count, typeof readFileSync, def.named === named, named, a(), dyn.default);
              console.log(import.meta.url, fileURLToPath(import.meta.url) === import.meta.filename, import.meta.dirname);
            `),
            'counter.js': file('export let count = 0; export function inc() { count++; }'),
            'legacy.cjs': file('exports.named = "cjs-named";'),
            'cycle-a.js': file("import { b } from './cycle-b.js'; export function a() { return 'a' + b(); }"),
            'cycle-b.js': file("import { a } from './cycle-a.js'; export function b() { return typeof a === 'function' ? 'b' : '?'; }"),
            'dyn.js': file('await 0; export default "dynamic";'),
          },
        },
      });
      const r = await run(page, 'node', ['esm/main.js']);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, '2 function true cjs-named ab dynamic\nfile:///home/project/esm/main.js true /home/project/esm\n');
    },
  },
  {
    name: 'process semantics: exit codes, beforeExit/exit, timers keep alive, uncaught error',
    async fn(page) {
      let r = await run(page, 'node', ['-e', "process.on('exit', (c) => console.log('exit', c)); setTimeout(() => { console.log('timer'); process.exitCode = 3 }, 30)"]);
      assert.equal(r.code, 3, r.out);
      assert.equal(r.out, 'timer\nexit 3\n');
      r = await run(page, 'node', ['-e', 'setTimeout(()=>{ throw new Error("boom") }, 1)']);
      assert.equal(r.code, 1);
      assert.match(r.out, /Error: boom/);
      assert.match(r.out, /Node\.js v20/);
      r = await run(page, 'node', ['-e', 'Promise.reject(new TypeError("nope"))']);
      assert.equal(r.code, 1);
      assert.match(r.out, /TypeError: nope/);
      r = await run(page, 'node', ['-e', 'const t = setInterval(() => {}, 1000); t.unref(); console.log("bye")']);
      assert.equal(r.code, 0);
      assert.equal(r.out, 'bye\n');
      r = await run(page, 'node', ['-e', 'process.exit(7); console.log("never")']);
      assert.equal(r.code, 7);
      assert.equal(r.out, '');
    },
  },
  {
    name: 'console.log formatting matches Node',
    async fn(page) {
      const r = await run(page, 'node', ['-e', "console.log({ a: 1, b: 'x', c: [1, 2, { d: new Map([[1, 2]]) }] }, new Set([1]), null, undefined, 10n, Symbol('s'), [ , 1], new Error('e').message, %o)".replace('%o', "'%s=%d', 'n', 42")]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, "{ a: 1, b: 'x', c: [ 1, 2, { d: [Map] } ] } Set(1) { 1 } null undefined 10n Symbol(s) [ <1 empty item>, 1 ] e %s=%d n 42\n");
    },
  },
  {
    name: 'jsh: pipes, redirects, globs, env, && ||, subshells',
    async fn(page) {
      const r = await sh(page, 'mkdir -p sh && cd sh && echo one > a.txt && echo two >> a.txt && cat a.txt | wc -l && ls *.txt && X=7 node -e "console.log(process.env.X)" && (false || echo fallback) && echo $HOME');
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, '2\na.txt\n7\nfallback\n/home/project\n');
    },
  },
  {
    name: 'child_process: execSync, spawn with pipes, exec, stdin',
    async fn(page) {
      await mount(page, {
        'cp.js': file(`
          const cp = require('child_process');
          console.log(cp.execSync('echo hi && echo err 1>&2', { stdio: 'pipe' }).toString().trim());
          const out = cp.execFileSync('node', ['-e', 'process.stdout.write(String(6*7))']).toString();
          console.log('file', out);
          const child = cp.spawn('node', ['-e', 'process.stdin.on("data", d => process.stdout.write("got:" + d)); process.stdin.on("end", () => process.exit(5))']);
          let buf = '';
          child.stdout.on('data', (d) => (buf += d));
          child.on('close', (code) => {
            console.log(buf, code);
            cp.exec('ls /usr/local/bin | grep -c ^np', (err, stdout) => console.log('exec', err, stdout.trim()));
          });
          child.stdin.write('ping');
          child.stdin.end();
          try { cp.execSync('exit 3', { stdio: 'pipe' }) } catch (e) { console.log('status', e.status) }
        `),
      });
      const r = await run(page, 'node', ['cp.js']);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, 'hi\nfile 42\nstatus 3\ngot:ping 5\nexec null 2\n');
    },
  },
  {
    name: 'stdin from the API input stream',
    async fn(page) {
      const r = await page.evaluate(async () => {
        const p = await window.wc.spawn('node', ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.toUpperCase()))']);
        let out = '';
        p.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
        const w = p.input.getWriter();
        await w.write('hello ');
        await w.write('world');
        await w.close();
        const code = await p.exit;
        return { code, out };
      });
      assert.equal(r.code, 0);
      assert.equal(r.out, 'HELLO WORLD\n');
    },
  },
  {
    name: 'crypto, zlib, Buffer',
    async fn(page) {
      const r = await run(page, 'node', [
        '-e',
        `const c = require('crypto'); const z = require('zlib');
         console.log(c.createHash('sha256').update('abc').digest('hex'));
         console.log(c.createHmac('sha1', 'k').update('d').digest('base64'));
         console.log(z.gunzipSync(z.gzipSync(Buffer.from('zip'.repeat(100)))).length, z.inflateSync(z.deflateSync('x')).toString());
         console.log(c.randomBytes(8).length, c.randomUUID().length, Buffer.from('hi').toString('base64url'), c.pbkdf2Sync('p', 's', 1, 8, 'sha256').toString('hex'));`,
      ]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\nK5DkHnwMyOL3XAKRDDiZzEaLoxY=\n300 x\n8 36 aGk 372cc9815244c4a2\n');
    },
  },
  {
    name: 'http server: preview through Service Worker + in-container fetch',
    timeout: 30000,
    async fn(page) {
      await mount(page, {
        'server.js': file(`
          const http = require('http');
          const server = http.createServer((req, res) => {
            if (req.url === '/json') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, method: req.method })); }
            if (req.url === '/echo') { let b = ''; req.on('data', d => b += d); req.on('end', () => res.end('echo:' + b)); return; }
            if (req.url === '/chunked') { res.write('a'); setTimeout(() => { res.write('b'); res.end('c'); }, 10); return; }
            if (req.url === '/redirect') { res.writeHead(302, { location: '/json' }); return res.end(); }
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<h1>hello from owc</h1><link rel="stylesheet" href="/style.css">');
          });
          server.listen(3000, async () => {
            console.log('listening', server.address().port);
            const r = await fetch('http://localhost:3000/json');
            console.log('self-fetch', r.status, JSON.stringify(await r.json()));
          });
        `),
      });
      await page.evaluate(() => {
        window.serverReady = new Promise((r) => window.wc.on('server-ready', (port, url) => r({ port, url })));
        window.srv = window.wc.spawn('node', ['server.js']).then((p) => {
          window.srvOut = '';
          p.output.pipeTo(new WritableStream({ write: (d) => (window.srvOut += d) }));
          return p;
        });
      });
      const { port, url } = await page.evaluate(() => window.serverReady);
      assert.equal(port, 3000);
      const res = await page.evaluate(async (u) => {
        const html = await (await fetch(u)).text();
        const json = await (await fetch(u + 'json')).json();
        const echo = await (await fetch(u + 'echo', { method: 'POST', body: 'xyz' })).text();
        const chunked = await (await fetch(u + 'chunked')).text();
        const redirected = await fetch(u + 'redirect');
        return { html, json, echo, chunked, redirectedUrl: redirected.url, redirectedBody: await redirected.text() };
      }, url);
      assert.match(res.html, /hello from owc/);
      assert.deepEqual(res.json, { ok: true, method: 'GET' });
      assert.equal(res.echo, 'echo:xyz');
      assert.equal(res.chunked, 'abc');
      assert.ok(res.redirectedUrl.endsWith('/json'), res.redirectedUrl);
      // iframe preview with absolute-path subresource routed via referrer
      const css = await page.evaluate(async (u) => {
        const f = document.createElement('iframe');
        f.src = u;
        document.body.appendChild(f);
        await new Promise((r) => (f.onload = r));
        return f.contentDocument.querySelector('h1').textContent;
      }, url);
      assert.equal(css, 'hello from owc');
      await new Promise((r) => setTimeout(r, 200));
      const out = await page.evaluate(() => window.srvOut);
      assert.match(out, /listening 3000\nself-fetch 200 \{"ok":true,"method":"GET"\}/);
      await page.evaluate(async () => (await window.srv).kill());
    },
  },
  {
    name: 'interactive jsh terminal session',
    async fn(page) {
      const out = await page.evaluate(async () => {
        const p = await window.wc.spawn('jsh', { terminal: { cols: 80, rows: 24 } });
        let out = '';
        p.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
        const w = p.input.getWriter();
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(100);
        await w.write('echo hi from tty\r');
        await wait(150);
        await w.write('node -e "console.log(process.stdout.isTTY, process.stdout.columns)"\r');
        await wait(600);
        await w.write('exit\r');
        await p.exit;
        return out;
      });
      assert.match(out, /hi from tty\r\n/);
      assert.match(out.replace(/\x1b\[[0-9;]*m/g, ''), /true 80\r\n/);
    },
  },
  {
    name: 'fs.watch events',
    async fn(page) {
      const r = await run(page, 'node', [
        '-e',
        `const fs = require('fs'); fs.mkdirSync('w', { recursive: true });
         const events = []; const w = fs.watch('w', (ev, f) => events.push(ev + ':' + f));
         fs.writeFileSync('w/x.txt', '1'); setTimeout(() => { fs.unlinkSync('w/x.txt'); setTimeout(() => { w.close(); console.log([...new Set(events)].join(',')) }, 20) }, 20);`,
      ]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, 'rename:x.txt,change:x.txt\n');
    },
  },
  {
    name: 'npm install (registry via proxy) + require installed package',
    timeout: 120000,
    async fn(page) {
      await mount(page, { npm1: { directory: { 'package.json': file(JSON.stringify({ name: 'npm1', version: '1.0.0', dependencies: { 'is-number': '^7.0.0', kleur: '^4.1.5' } })) } } });
      const r = await run(page, 'npm', ['install'], { cwd: 'npm1' });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /added 2 packages/);
      const r2 = await run(page, 'node', ['-e', "console.log(require('is-number')(5), typeof require('kleur').red === 'function')"], { cwd: 'npm1' });
      assert.equal(r2.out, 'true true\n');
      const lock = await page.evaluate(() => window.wc.fs.readFile('npm1/package-lock.json', 'utf-8'));
      assert.match(lock, /"node_modules\/is-number"/);
    },
  },
  {
    name: 'npm: express app served through the preview',
    timeout: 180000,
    async fn(page) {
      await mount(page, {
        app: {
          directory: {
            'package.json': file(JSON.stringify({ name: 'app', version: '1.0.0', scripts: { start: 'node index.js' }, dependencies: { express: '^4.21.0' } })),
            'index.js': file(`
              const express = require('express');
              const app = express();
              app.use(express.json());
              app.get('/', (req, res) => res.send('<h1>Express in OWC</h1>'));
              app.post('/api', (req, res) => res.json({ got: req.body }));
              app.use(express.static('public'));
              app.listen(4000, () => console.log('express up'));
            `),
            public: { directory: { 'hello.txt': file('static file') } },
          },
        },
      });
      const r = await run(page, 'npm', ['install'], { cwd: 'app' });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /added \d+ packages/);
      await page.evaluate(() => {
        window.expressReady = new Promise((res) => window.wc.on('server-ready', (port, url) => port === 4000 && res(url)));
        window.express = window.wc.spawn('npm', ['start'], { cwd: 'app' }).then((p) => {
          window.expressOut = '';
          p.output.pipeTo(new WritableStream({ write: (d) => (window.expressOut += d) }));
          return p;
        });
      });
      const url = await page.evaluate(() => window.expressReady);
      const res = await page.evaluate(async (u) => {
        const home = await (await fetch(u)).text();
        const api = await (await fetch(u + 'api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }) })).json();
        const stat = await (await fetch(u + 'hello.txt')).text();
        const notFound = (await fetch(u + 'nope')).status;
        return { home, api, stat, notFound };
      }, url);
      assert.equal(res.home, '<h1>Express in OWC</h1>');
      assert.deepEqual(res.api, { got: { a: 1 } });
      assert.equal(res.stat, 'static file');
      assert.equal(res.notFound, 404);
      await page.evaluate(async () => (await window.express).kill());
    },
  },
  {
    name: 'outbound HTTPS via proxy (fetch + https.get)',
    timeout: 30000,
    async fn(page) {
      const r = await run(page, 'node', [
        '-e',
        `fetch('https://example.com').then(r => r.text()).then(t => console.log('fetch', /Example Domain/.test(t)));
         require('https').get('https://example.com/', (res) => { let b=''; res.on('data', d => b += d); res.on('end', () => console.log('https', res.statusCode, /Example Domain/.test(b))) });`,
      ]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /fetch true/);
      assert.match(r.out, /https 200 true/);
    },
  },
  {
    name: 'raw TCP via proxy relay (net.connect to example.com:80)',
    timeout: 30000,
    async fn(page) {
      const r = await run(page, 'node', [
        '-e',
        `const s = require('net').connect(80, 'example.com', () => s.write('HEAD / HTTP/1.1\\r\\nHost: example.com\\r\\nConnection: close\\r\\n\\r\\n'));
         let b = ''; s.on('data', d => b += d); s.on('close', () => console.log(b.split('\\r\\n')[0]));`,
      ]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^HTTP\/1\.1 200/);
    },
  },
];

export const stressTests = [
  {
    name: 'ESM-only packages (chalk@5, nanoid@5) + import from CJS via dynamic import',
    timeout: 120000,
    async fn(page) {
      await mount(page, {
        esmpkgs: {
          directory: {
            'package.json': file(JSON.stringify({ name: 'esmpkgs', version: '1.0.0', type: 'module', dependencies: { chalk: '^5.3.0', nanoid: '^5.0.7' } })),
            'index.js': file("import chalk from 'chalk'; import { nanoid } from 'nanoid'; console.log(typeof chalk.red, nanoid().length);"),
            'legacy.cjs': file("import('nanoid').then(m => console.log('cjs->esm', m.nanoid(5).length));"),
          },
        },
      });
      const r = await run(page, 'npm', ['install'], { cwd: 'esmpkgs' });
      assert.equal(r.code, 0, r.out);
      const r2 = await sh(page, 'node index.js && node legacy.cjs', { cwd: 'esmpkgs' });
      assert.equal(r2.out, 'function 21\ncjs->esm 5\n', r2.out);
    },
  },
  {
    name: 'vite dev server',
    timeout: 240000,
    async fn(page) {
      await mount(page, {
        vite: {
          directory: {
            'package.json': file(JSON.stringify({ name: 'v', version: '1.0.0', type: 'module', scripts: { dev: 'vite --port 5173' }, devDependencies: { vite: '^5.4.0' } })),
            'index.html': file('<!doctype html><html><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>'),
            'main.js': file("document.querySelector('#app').textContent = 'vite works';"),
          },
        },
      });
      const r = await run(page, 'npm', ['install'], { cwd: 'vite' });
      assert.equal(r.code, 0, r.out);
      await page.evaluate(() => {
        window.viteReady = new Promise((res) => window.wc.on('server-ready', (port, url) => port === 5173 && res(url)));
        window.viteProc = window.wc.spawn('npm', ['run', 'dev'], { cwd: 'vite' }).then((p) => {
          window.viteOut = '';
          p.output.pipeTo(new WritableStream({ write: (d) => (window.viteOut += d) }));
          p.exit.then((c) => (window.viteExit = c));
          return p;
        });
      });
      const url = await Promise.race([
        page.evaluate(() => window.viteReady),
        new Promise((_, rej) => setTimeout(async () => rej(new Error('vite did not start:\n' + (await page.evaluate(() => window.viteOut)))), 90000)),
      ]);
      const html = await page.evaluate(async (u) => (await fetch(u)).text(), url);
      assert.match(html, /\/@vite\/client/);
      const js = await page.evaluate(async (u) => (await fetch(u + 'main.js')).text(), url);
      assert.match(js, /vite works/);
      // HMR: the preview's WebSocket is tunnelled into the container; an edit reloads the page
      await page.evaluate((u) => {
        const f = document.createElement('iframe');
        f.id = 'vitepv';
        f.src = u;
        document.body.appendChild(f);
      }, url);
      const text = () => page.evaluate(() => document.getElementById('vitepv').contentDocument?.querySelector('#app')?.textContent);
      for (let i = 0; i < 40 && (await text()) !== 'vite works'; i++) await new Promise((r) => setTimeout(r, 250));
      assert.equal(await text(), 'vite works');
      await new Promise((r) => setTimeout(r, 1500));
      await page.evaluate(() => window.wc.fs.writeFile('vite/main.js', "document.querySelector('#app').textContent = 'hot reloaded'"));
      for (let i = 0; i < 40 && (await text()) !== 'hot reloaded'; i++) await new Promise((r) => setTimeout(r, 250));
      assert.equal(await text(), 'hot reloaded');
      await page.evaluate(async () => (await window.viteProc).kill());
    },
  },
];
