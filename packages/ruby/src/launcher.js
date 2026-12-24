// The `ruby`, `irb`, `gem`, `bundle`, … commands: instantiate CRuby (ruby.wasm) on the container's
// WASI and hand over to src/ruby/lib/owc/boot.rb.
import { RubyVM } from '@ruby/wasm-wasi/dist/vm';
import boot from './ruby/lib/owc/boot.rb';
import hooks from './ruby/lib/owc/hooks.rb';
import netHttp from './ruby/lib/owc/net_http.rb';
import processRb from './ruby/lib/owc/process.rb';
import rpc from './ruby/lib/owc/rpc.rb';
import openssl from './ruby/lib/openssl.rb';
import socket from './ruby/lib/socket.rb';
import ioWait from './ruby/lib/io/wait.rb';
import ioNonblock from './ruby/lib/io/nonblock.rb';
import { withVirtualFds } from './vfd.js';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { WASI } = require('node:wasi');
const owc = require('owc:host');

// Outside /usr, which the runtime's embedded standard library hides from Ruby.
const LIB = '/opt/owc-ruby/lib';
const LIBS = {
  'owc/boot.rb': boot,
  'owc/hooks.rb': hooks,
  'owc/net_http.rb': netHttp,
  'owc/process.rb': processRb,
  'owc/rpc.rb': rpc,
  'openssl.rb': openssl,
  'socket.rb': socket,
  'io/wait.rb': ioWait,
  'io/nonblock.rb': ioNonblock,
};
const BINSTUB = '# owc-ruby-binstub';

const command = path.basename(process.argv[1]);
const env = { HOME: '/home', ...process.env, PWD: process.cwd() };
env.GEM_HOME ||= `${env.HOME}/.gem/ruby/4.0.0`;
// Bundler installs gems on parallel threads by default.
env.BUNDLE_JOBS ||= '1';
// There is one user in the container.
env.BUNDLE_SILENCE_ROOT_WARNING ||= '1';
// Executables of installed gems, where Ruby (which cannot see the container's /usr) can find them.
env.PATH = `${env.PATH}:${env.GEM_HOME}/bin`;

function installLibs() {
  for (const [name, source] of Object.entries(LIBS)) {
    const file = `${LIB}/${name}`;
    let current;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch {}
    if (current === source) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
}

// Ruby cannot see /usr/local/bin, so executables of installed gems get their commands from here.
function linkGemExecutables() {
  let names = [];
  try {
    names = fs.readdirSync(`${env.GEM_HOME}/bin`);
  } catch {}
  // Drop the commands of gems that have since been uninstalled.
  for (const name of fs.readdirSync('/usr/local/bin')) {
    const file = `/usr/local/bin/${name}`;
    if (!names.includes(name) && fs.readFileSync(file, 'utf8').includes(BINSTUB)) fs.unlinkSync(file);
  }
  for (const name of names) {
    const file = `/usr/local/bin/${name}`;
    if (fs.existsSync(file)) continue;
    fs.writeFileSync(file, `#!/bin/sh\n${BINSTUB}\nexec ruby '${env.GEM_HOME}/bin/${name}' "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
}

const ops = {
  boot: () => [{ command, argv: process.argv.slice(2), cwd: process.cwd() }],
  listen: ({ port }) => [{ port: owc.net.listen(port) }],
  connect: ({ port }) => [{ id: owc.net.connect(port) }],
  accept: ({ port, timeout }) => [owc.net.accept(port, timeout)],
  shutdown: ({ id }) => [owc.net.shutdown(id)],
  chmod: ({ path: file, mode }) => [fs.chmodSync(file, mode)],
  fetch({ url, method, headers }, body) {
    const r = owc.fetchSync(url, { method, headers, body: body.length ? body : undefined });
    return [{ status: r.status, statusText: r.statusText, url: r.url, headers: r.headers }, r.body];
  },
  spawn({ argv, cwd, env: childEnv, out, err, stdin }, input) {
    const pipe = (mode) => (mode === 'capture' ? 'pipe' : 'inherit');
    const r = childProcess.spawnSync(argv[0], argv.slice(1), {
      cwd,
      env: childEnv,
      stdio: [stdin, pipe(out), pipe(err)],
      input: stdin === 'pipe' ? input : undefined,
    });
    if (r.error) return [{ pid: 0, status: 127, signal: null, error: r.error.message, stdoutLen: 0 }];
    const stdout = r.stdout ?? new Uint8Array(0);
    const stderr = r.stderr ?? new Uint8Array(0);
    const both = new Uint8Array(stdout.length + stderr.length);
    both.set(stdout);
    both.set(stderr, stdout.length);
    return [{ pid: r.pid, status: r.status, signal: r.signal, stdoutLen: stdout.length }, both];
  },
};

async function main() {
  const module = new WebAssembly.Module(owc.loadAsset('ruby/ruby.wasm'));
  installLibs();
  if (command === 'gem' || command === 'bundle' || command === 'bundler') process.on('exit', linkGemExecutables);

  const wasi = new WASI({ version: 'preview1', args: ['ruby'], env, preopens: { '/': '/' }, returnOnExit: false });
  let memory;
  const getMemory = () => memory;
  const imports = withVirtualFds({ ...wasi.wasiImport }, {
    net: owc.net,
    memory: getMemory,
    call: (op, args, body) => ops[op](args, body),
  });
  const { vm } = await RubyVM.instantiateModule({
    module,
    wasip1: { wasiImport: imports, initialize: (instance) => wasi.initialize(instance) },
    setMemory: (m) => (memory = m),
    // RubyGems is required by boot.rb: loading it during VM startup leaves it half initialised.
    args: ['ruby', '--disable-gems', '-EUTF-8', '-e_=0'],
  });
  vm.eval(`$LOAD_PATH.unshift('${LIB}'); require '${LIB}/owc/boot.rb'; OWC.main`);
}

owc.track(
  main().catch((e) => {
    process.stderr.write(`${command}: ${e?.stack || e?.message || e}\n`);
    process.exit(1);
  }),
);
