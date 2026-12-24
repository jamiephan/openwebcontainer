import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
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

export const tests = [
  {
    name: 'script, args, stdin, options and exit codes',
    timeout: 90000,
    async fn(page) {
      await ok(page, `ruby --version`, 'ruby 4.0', 'wasm32-wasi');
      await mount(page, {
        'main.rb': file('require_relative "lib"\nputs greet(ARGV.join(",")), __FILE__ == $0\nFile.write("out.txt", "from ruby")\nputs DATA.read\n__END__\ndata section\n'),
        'lib.rb': file('def greet(x) = "hi #{x}"\nat_exit { puts "bye" }\n'),
      });
      await ok(page, `ruby main.rb a b && cat out.txt`, 'hi a,b\ntrue\ndata section\nbye\nfrom ruby');
      await ok(page, `echo 'puts ARGV.sum(&:to_i)' | ruby - 1 2 3`, '6');
      await ok(page, `printf 'a\\nb\\n' | ruby -ne 'puts $_.upcase'`, 'A\nB');
      await ok(page, `ruby -rjson -e 'puts JSON.generate(pwd: Dir.pwd)' && ruby -c main.rb`, '{"pwd":"/home/', 'Syntax OK');
      await ok(page, `ruby -e 'p STDOUT.tty?, [1, 2].lazy.map { _1 * 2 }.each.next'`, 'false\n2');
      assert.equal((await run(page, 'ruby', ['-e', 'exit 3'])).code, 3);
      const err = await sh(page, `printf 'def f = raise(ArgumentError, "boom")\\nf\\n' > e.rb; ruby e.rb`);
      assert.equal(err.code, 1);
      assert.match(err.out, /e\.rb:1:in .*boom \(ArgumentError\)/);
      assert.match(err.out, /from e\.rb:2:in '<main>'/);
      assert.ok(!err.out.includes('/opt/owc-ruby'), err.out);
      const syntax = await sh(page, `ruby -e 'def x'`);
      assert.equal(syntax.code, 1);
      assert.match(syntax.out, /SyntaxError/);
    },
  },
  {
    name: 'child processes, chmod, HTTP and in-process sockets',
    timeout: 90000,
    async fn(page) {
      await mount(page, {
        'p.rb': file(`require 'open3'
p system('echo child; exit 2'), $?.exitstatus
p \`node -p 1+1\`
p Open3.capture3('cat', stdin_data: 'piped')[0]
File.write('x.sh', 'x')
File.chmod(0o755, 'x.sh')
p File.executable?('x.sh')
`),
        's.rb': file(`require 'socket'
server = TCPServer.new(0)
client = TCPSocket.new('localhost', server.addr[1])
peer = server.accept
client.puts 'ping'
p IO.select([peer], nil, nil, 1).first.size, peer.gets
peer.write 'pong'
peer.close
p client.read
p IO.select([server], nil, nil, 0.1)
r, w = IO.pipe
w << 'z'
w.close
p r.read
`),
      });
      await ok(page, 'ruby p.rb', 'child\nfalse\n2\n"2\\n"\n"piped"\ntrue');
      await ok(page, 'ruby s.rb', '1\n"ping\\n"\n"pong"\nnil\n"z"');
      await ok(page, `ruby -e 'require "open-uri"; puts URI.open("https://example.com/").read'`, 'Example Domain');
    },
  },
  {
    name: 'irb and Ctrl+C',
    timeout: 90000,
    async fn(page) {
      await ok(page, `printf '1 + 1\\ndef f\\n  20 + 1\\nend\\nf * 2\\nraise "x"\\n' | irb`, '=> 2\n=> :f\n=> 42', 'x (RuntimeError)');
      const out = await page.evaluate(async () => {
        const proc = await window.wc.spawn('jsh', [], { terminal: { cols: 80, rows: 24 } });
        let text = '';
        proc.output.pipeTo(new WritableStream({ write: (d) => void (text += d) }));
        const input = proc.input.getWriter();
        const until = async (s) => {
          for (let i = 0; i < 300 && !text.includes(s); i++) await new Promise((r) => setTimeout(r, 100));
        };
        await input.write("ruby -e 'puts :spinning; STDOUT.flush; loop {}'\r");
        await until('spinning\r\n');
        await input.write('\x03');
        await input.write('echo after-$((40+2))\r');
        await until('after-42');
        proc.kill();
        return text;
      });
      assert.ok(out.includes('after-42'), out);
    },
  },
  {
    name: 'gem install, bundle, rake and native extension errors',
    timeout: 180000,
    async fn(page) {
      await ok(page, `gem install rainbow && gem list rainbow`, 'Successfully installed rainbow', 'rainbow (');
      await ok(page, `ruby -e 'require "rainbow"; puts Rainbow("colour").red.class'`, 'Rainbow::');
      await mount(page, {
        app: {
          directory: {
            Gemfile: file('source "https://rubygems.org"\ngem "rack"\n'),
            Rakefile: file('task(:default) { sh "echo from-rake" }\n'),
          },
        },
      });
      await ok(page, `cd app && bundle install && bundle exec ruby -e 'require "rack"; puts Rack.release' && cat Gemfile.lock`, 'Bundle complete!', 'rack (3.');
      await ok(page, `cd app && rake`, 'from-rake');
      const r = await sh(page, `gem install bigdecimal`);
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.out, /native \(C\) extension/);
    },
  },
  {
    name: 'template runs a plain script',
    timeout: 60000,
    async fn(page) {
      await mount(page, tree(new URL('ruby/', templates)));
      await ok(page, 'ruby main.rb && cat inventory.csv', 'Total value: 84.50', 'Sapphire,9.75,2');
    },
  },
  {
    name: 'sinatra template serves a page on port 4567',
    timeout: 180000,
    async fn(page) {
      await mount(page, tree(new URL('sinatra/', templates)));
      await withServer(page, 'bundle install && bundle exec ruby app.rb', 4567, async (url) => {
        const home = await get(page, url);
        assert.equal(home.status, 200);
        assert.match(home.text, /Hello from Sinatra/);
        assert.match((await get(page, `${url}style.css`)).text, /font-family/);
        const posted = await get(page, `${url}notes`, { method: 'POST', body: 'note=from+the+test', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        assert.match(posted.text, /from the test/);
        assert.match((await get(page, `${url}api/notes`)).text, /"from the test"/);
      });
    },
  },
  {
    name: 'roda template: CSRF-protected form POST, session and redirect',
    timeout: 150000,
    async fn(page) {
      await mount(page, tree(new URL('roda/', templates)));
      await withServer(page, 'bundle install && bundle exec rackup -p 9292', 9292, async (url) => {
        // A real tab: cookies are kept by the preview, and the form carries the CSRF token.
        const tab = await page.context().newPage();
        try {
          await tab.goto(url);
          await tab.fill('input[name=title]', 'from the test');
          await tab.click('form.add button');
          await tab.waitForSelector('.notice');
          const text = await tab.innerText('body');
          assert.match(text, /Added .from the test/);
          assert.match(text, /Visits in this session: 2/);
        } finally {
          await tab.close();
        }
      });
    },
  },
  {
    name: 'rack template: form POST follows its redirect and sets a cookie',
    timeout: 150000,
    async fn(page) {
      await mount(page, tree(new URL('rack/', templates)));
      await withServer(page, 'bundle install && bundle exec rackup -p 9292', 9292, async (url) => {
        const tab = await page.context().newPage();
        try {
          await tab.goto(url);
          await tab.fill('input[name=name]', 'Ada');
          await tab.fill('input[name=message]', '<i>hi</i>');
          await tab.click('button');
          await tab.waitForSelector('time');
          assert.match(await tab.innerText('ul'), /Ada .*\n<i>hi<\/i>/);
          assert.equal(await tab.inputValue('input[name=name]'), 'Ada');
        } finally {
          await tab.close();
        }
      });
    },
  },
];
