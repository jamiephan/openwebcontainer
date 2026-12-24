import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { file, get, mount, run, sh, withServer } from './_util.mjs';

const templates = fileURLToPath(new URL('../../../examples/demo/templates/', import.meta.url));

/** A demo template's files as a mountable tree. */
function template(dir) {
  const full = path.join(templates, dir);
  return Object.fromEntries(
    readdirSync(full).map((name) => {
      const p = path.join(full, name);
      return [name, statSync(p).isDirectory() ? { directory: template(path.join(dir, name)) } : file(readFileSync(p, 'utf8'))];
    }),
  );
}

const check = (r, code, ...expected) => {
  if (r.code !== code || expected.some((e) => !(typeof e === 'string' ? r.out.includes(e) : e.test(r.out)))) {
    throw new Error(`expected exit ${code} and ${expected.join(', ')}; got ${r.code}:\n${r.out}`);
  }
};
const includes = (text, ...expected) => {
  for (const e of expected) if (!text.includes(e)) throw new Error(`expected ${JSON.stringify(e)} in:\n${text.slice(0, 2000)}`);
};

export const tests = [
  {
    name: 'php: version, -r, errors and exit codes',
    timeout: 90000,
    async fn(page) {
      let t = Date.now();
      check(await run(page, 'php', ['--version']), 0, /^PHP 8\.5\.\d+ \(cli\)/);
      console.log(`  php first run ${Date.now() - t}ms`);
      t = Date.now();
      let r = await run(page, 'php', ['-r', 'echo PHP_OS, " ", 6 * 7, " ", $argv[1], "\\n"; exit(3);', 'arg']);
      console.log(`  php warm run ${Date.now() - t}ms`);
      check(r, 3, 'Linux 42 arg');
      if (r.out.includes('munmap')) throw new Error(r.out);
      check(await run(page, 'php', ['-r', 'throw new Exception("boom");']), 255, 'Uncaught Exception: boom');
      await mount(page, { 'bad.php': file('<?php (') }, '');
      check(await run(page, 'php', ['-l', 'bad.php']), 255, 'Parse error');
      check(await run(page, 'php', ['missing.php']), 1, 'Could not open input file');
      check(await run(page, 'php', ['-m']), 0, 'mbstring', 'openssl', 'pdo_sqlite', 'zip', 'dom', 'Phar');
    },
  },
  {
    name: 'php: scripts work on the container files, stdin and child processes',
    timeout: 90000,
    async fn(page) {
      await mount(page, {
        'main.php': file(`<?php
require 'lib/greet.php';
echo greet($argv[1]), " in ", getcwd(), "\\n";
mkdir('out');
file_put_contents('out/a.txt', "one\\n");
file_put_contents('out/a.txt', "two\\n", FILE_APPEND);
rename('out/a.txt', 'out/b.txt');
fwrite(STDERR, "to stderr\\n");
$db = new PDO('sqlite:out/db.sqlite');
$db->exec('CREATE TABLE t (x); INSERT INTO t VALUES (41)');
echo 'sqlite ', $db->query('SELECT x + 1 FROM t')->fetchColumn(), "\\n";
$zip = new ZipArchive;
$zip->open('out/z.zip', ZipArchive::CREATE);
$zip->addFromString('q', 'zipped');
$zip->close();
echo file_get_contents('zip://' . getcwd() . '/out/z.zip#q'), ' ', mb_strtoupper('é'), "\\n";
echo 'node says ', exec('node -e "console.log(1 + 1)"'), "\\n";
echo \`cat out/b.txt\`;
`),
        lib: { directory: { 'greet.php': file('<?php function greet($n) { return "hello $n"; }') } },
      }, '');
      check(await sh(page, 'php main.php world && cat out/b.txt'), 0, 'hello world in /home/project', 'to stderr', 'sqlite 42', 'zipped É', 'node says 2', 'one\ntwo\none\ntwo');
      check(await sh(page, `echo '<?php echo "from stdin ", 1 + 1;' | php`), 0, 'from stdin 2');
      check(await sh(page, `printf 'a\\nb\\n' | php -r 'while (($l = fgets(STDIN)) !== false) echo ">$l";'`), 0, '>a\n>b');
      check(await sh(page, `printf 'bob\\n' | php -r '$n = readline("name? "); echo "got $n";'`), 0, 'name? got bob');
      check(await sh(page, `printf '$x = 2;\\necho $x * 21;\\nexit\\n' | php -a`), 0, 'php > ', '42');
      check(await run(page, 'composer', ['--version']), 0, 'Composer version 2.');
    },
  },
  {
    name: 'php: a running script can be killed',
    timeout: 60000,
    async fn(page) {
      const code = await page.evaluate(async () => {
        const proc = await window.wc.spawn('php', ['-r', 'echo "go"; while (true) {}']);
        const reader = proc.output.getReader();
        await reader.read();
        proc.kill();
        return proc.exit;
      });
      if (code === 0) throw new Error('expected a signal exit code');
    },
  },
  {
    name: 'php: -S serves scripts, forms, uploads and static files',
    timeout: 120000,
    async fn(page) {
      await mount(page, {
        public: {
          directory: {
            'index.php': file(`<?php
header('X-Test: yes');
error_log('logged by the script');
echo json_encode([$_GET, $_POST, $_COOKIE, $_SERVER['PATH_INFO'] ?? '', $_SERVER['SCRIPT_NAME'], file_get_contents('php://input')]);
if (isset($_FILES['f'])) echo ' file=', $_FILES['f']['name'], ':', file_get_contents($_FILES['f']['tmp_name']);
static $n = 0;
echo ' n=', ++$n, getenv('HTTP_X_ONCE') ? ' once' : '';
`),
            'style.css': file('body { color: red }'),
            'count.php': file(`<?php session_start(); echo $_SESSION['n'] = ($_SESSION['n'] ?? 0) + 1;`),
            'tea.php': file(`<?php http_response_code(418); echo 'tea';`),
            'go.php': file(`<?php header('Location: style.css');`),
            'crash.php': file(`<?php function f() { f(); } f();`),
          },
        },
        'router.php': file(`<?php
if ($_SERVER['REQUEST_URI'] === '/hello') { echo 'routed'; return true; }
return false;
`),
        // Cookies are kept by hand: the browser drops those of the preview.
        'client.php': file(`<?php
$url = 'http://localhost:8000/count.php';
$first = fopen($url, 'r');
echo stream_get_contents($first);
preg_match('/PHPSESSID=[^;]+/', implode("\\n", stream_get_meta_data($first)['wrapper_data']), $m);
echo file_get_contents($url, false, stream_context_create(['http' => ['header' => "Cookie: {$m[0]}"]]));
`),
      }, '');
      await withServer(page, 'php -S localhost:8000 -t public', 8000, async (url) => {
        let r = await get(page, `${url}?a=1&b[]=2`, { headers: { 'x-once': '1' } });
        includes(r.text, '{"a":"1","b":["2"]}', '"\\/index.php"', 'n=1 once');
        r = await get(page, `${url}index.php/extra/path`);
        includes(r.text, '\\/extra\\/path', 'n=1');
        if (r.text.includes('once')) throw new Error('a header of an earlier request is still set');
        r = await get(page, url, { method: 'POST', body: 'name=a+b', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        includes(r.text, '{"name":"a b"}', '"name=a+b"');
        const upload = await page.evaluate(async (u) => {
          const form = new FormData();
          form.set('f', new Blob(['file data']), 'up.txt');
          return (await fetch(u, { method: 'POST', body: form })).text();
        }, url);
        includes(upload, 'file=up.txt:file data');
        includes((await get(page, `${url}style.css`)).text, 'color: red');
        includes((await get(page, `${url}go.php`)).text, 'color: red');
        r = await get(page, `${url}tea.php`);
        if (r.status !== 418 || r.text !== 'tea') throw new Error(JSON.stringify(r));
        if ((await get(page, `${url}missing.css`)).status !== 404) throw new Error('expected 404');
        check(await run(page, 'php', ['client.php']), 0, '12');
        r = await get(page, `${url}crash.php`);
        if (r.status !== 500) throw new Error(`crash.php: ${JSON.stringify(r)}`);
        includes((await get(page, `${url}tea.php`)).text, 'tea');
        includes(await page.evaluate(() => window.__srv.out), 'Development Server (http://localhost:8000) started', '[418]: GET /tea.php', 'logged by the script', '[404]: GET /missing.css');
      });
      await withServer(page, 'php -S 0.0.0.0:8000 -t public router.php', 8000, async (url) => {
        includes((await get(page, `${url}hello`)).text, 'routed');
        includes((await get(page, `${url}style.css`)).text, 'color: red');
        includes((await get(page, `${url}any/route`)).text, '\\/any\\/route');
      });
    },
  },
  {
    name: 'php: the PHP template',
    timeout: 90000,
    async fn(page) {
      await mount(page, { 'tpl-php': { directory: template('php') } }, '');
      await withServer(page, 'cd tpl-php && php -S localhost:8000', 8000, async (url) => {
        includes((await get(page, url)).text, '<h1>Guestbook</h1>');
        includes((await get(page, `${url}about.php`)).text, 'pdo_sqlite');
        const signed = await get(page, url, { method: 'POST', body: 'name=Ada&message=%3Chello%3E', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        includes(signed.text, 'Thanks for signing!', 'Ada', '&lt;hello&gt;');
      });
    },
  },
  {
    // Talks to Packagist and GitHub, through the proxy.
    name: 'php: the Slim template installs with Composer and serves',
    timeout: 110000,
    async fn(page) {
      await mount(page, { 'tpl-slim': { directory: template('slim') } }, '');
      let t = Date.now();
      check(await sh(page, 'cd tpl-slim && composer install --no-interaction'), 0, 'Generating autoload files');
      console.log(`  composer install ${Date.now() - t}ms`);
      t = Date.now();
      await withServer(page, 'cd tpl-slim && php -S 0.0.0.0:8000 -t public', 8000, async (url) => {
        console.log(`  php -S ready ${Date.now() - t}ms`);
        includes((await get(page, `${url}?name=Grace`)).text, 'Hello, Grace!');
        includes((await get(page, `${url}api/hello/slim`)).text, '{"hello":"slim"');
      });
    },
  },
  {
    // Talks to Packagist and GitHub, through the proxy.
    name: 'php: the Laravel template installs, and its CSRF-protected forms add and delete notes',
    timeout: 150000,
    async fn(page) {
      await mount(page, { 'tpl-laravel': { directory: template('laravel') } }, '');
      const t = Date.now();
      check(await sh(page, 'cd tpl-laravel && composer install --no-interaction'), 0, 'Application key set', 'create_notes_table');
      console.log(`  composer install ${Date.now() - t}ms`);
      await withServer(page, 'cd tpl-laravel && php artisan serve', 8000, async (url) => {
        const [added, deleted] = await page.evaluate(async (u) => {
          const send = async (path, fields) => (await fetch(new URL(path, u), { method: 'POST', body: new URLSearchParams(fields) })).text();
          const _token = (await (await fetch(u)).text()).match(/name="_token" value="([^"]+)"/)[1];
          const added = await send('notes', { _token, body: 'from the test' });
          const note = added.match(/action="(notes\/\d+)"/)[1];
          return [added, await send(note, { _token, _method: 'DELETE' })];
        }, url);
        includes(added, 'Note added.', 'from the test');
        includes(deleted, 'Note deleted.', 'No notes yet.');
      });
    },
  },
  {
    name: 'php: the Symfony template keeps a list in the session',
    timeout: 120000,
    async fn(page) {
      await mount(page, { 'tpl-symfony': { directory: template('symfony') } }, '');
      check(await sh(page, 'cd tpl-symfony && composer install --no-interaction'), 0, 'cache:clear [OK]');
      await withServer(page, 'cd tpl-symfony && php -S 0.0.0.0:8000 -t public', 8000, async (url) => {
        const post = (path, body) => get(page, url + path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        includes((await post('add', 'title=from+the+test')).text, 'Added &quot;from the test&quot;.');
        includes((await post('remove/0', '')).text, 'Nothing to do yet.');
      });
    },
  },
  {
    // Also a large download (the WordPress archive is 27 MB) and a login that depends on cookies.
    name: 'php: the WordPress template installs on SQLite and logs in',
    timeout: 150000,
    async fn(page) {
      await mount(page, { 'tpl-wp': { directory: template('wordpress') } }, '');
      check(await sh(page, 'cd tpl-wp && composer install --no-interaction'), 0, 'Installed.');
      await withServer(page, 'cd tpl-wp && php -S 0.0.0.0:8000 -t wordpress', 8000, async (url) => {
        includes((await get(page, url)).text, 'Hello world!');
        // the test cookie WordPress insists on comes with the login form
        await get(page, `${url}wp-login.php`);
        const body = 'log=admin&pwd=password&wp-submit=Log+In&testcookie=1';
        const admin = await get(page, `${url}wp-login.php`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        includes(admin.text, 'Dashboard', 'Howdy');
      });
    },
  },
];
