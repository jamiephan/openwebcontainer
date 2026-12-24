// One PHP instance: the Emscripten module of a SAPI, with its extensions, the container's files and
// this process' stdio.
import { mountContainer } from './vfs.js';
import { httpFetch, headerBridge } from './net.js';
import { processBridge } from './process.js';
import prelude from './prelude.php';
import router from './router.php';

const host = require('owc:host');
const fs = require('fs');
const tty = require('tty');

/** Extensions in load order (dependants after what they need). */
const EXTENSIONS = ['zlib', 'dom', 'xml', 'simplexml', 'xmlreader', 'xmlwriter', 'mbstring', 'openssl', 'sqlite', 'pdo-sqlite', 'phar', 'zip'];

export const PRELUDE = '/owc/prelude.php';
export const ROUTER = '/owc/router.php';
export const COMPOSER = '/owc/composer.phar';

let libraries;
/** The shared libraries: one asset, `[u32 header length][JSON name → [offset, length]][files]`. */
function library(name) {
  if (!libraries) {
    const data = host.loadAsset('php/extensions.bin.gz');
    const length = new DataView(data.buffer, data.byteOffset).getUint32(0);
    const index = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + length)));
    libraries = { index, data: data.subarray(4 + length) };
  }
  const at = libraries.index[name];
  return at && libraries.data.subarray(at[0], at[0] + at[1]);
}

globalThis.__owcFetch = async (input, init) => {
  const url = String(input);
  // Emscripten "fetches" the libraries that extensions depend on.
  if (url.startsWith('owc-lib:')) return new Response(library(url.slice(8))?.slice() ?? null, { status: library(url.slice(8)) ? 200 : 404 });
  return httpFetch(input, init);
};
// The module is built for a web page; vrzno looks these up while starting.
globalThis.window ??= globalThis;
globalThis.document ??= { addEventListener() {}, getElementById: () => null };

/** Write to one of the process' descriptors; a closed pipe ends the program, as SIGPIPE would. */
export function writeOut(fd, bytes) {
  try {
    for (let at = 0; at < bytes.length; ) at += fs.writeSync(fd, bytes, at, bytes.length - at);
  } catch (e) {
    if (e.code === 'EPIPE') process.exit(141);
    throw e;
  }
}

// PHP's allocator trims its mappings, which Emscripten refuses; the complaint is harmless noise.
const NOISE = /\n?(mmap\(\) fixed|mmap\(\)|munmap\(\)) failed: \[\d+\] [^\n]*\n?/g;
export const quiet = (bytes) => {
  const text = Buffer.from(bytes).toString('latin1');
  return /map\(\)/.test(text) ? Buffer.from(text.replace(NOISE, ''), 'latin1') : bytes;
};

/** A blocking line of standard input for readline() and `php -a`; null at end of input. */
function readLine() {
  const bytes = [];
  const byte = Buffer.alloc(1);
  while (fs.readSync(0, byte, 0, 1, null)) {
    bytes.push(byte[0]);
    if (byte[0] === 10) break;
  }
  return bytes.length ? Buffer.from(bytes).toString() : null;
}

const ini = (extra) => `extension_dir=/preload
${EXTENSIONS.map((n) => `extension=php-${n}.so`).join('\n')}
date.timezone=UTC
disable_functions=exec,shell_exec,system,passthru,proc_open,proc_close,proc_get_status,proc_terminate,popen,pclose,sleep,usleep,http_get_last_response_headers,http_clear_last_response_headers
auto_prepend_file=${PRELUDE}
sys_temp_dir=/tmp
upload_tmp_dir=/tmp
session.save_path=/tmp
cgi.fix_pathinfo=0
cgi.force_redirect=0
${extra}
`;

const compiled = new Map();
function wasmModule(sapi) {
  if (!compiled.has(sapi)) compiled.set(sapi, new WebAssembly.Module(host.loadAsset(`php/php-${sapi}.wasm.gz`)));
  return compiled.get(sapi);
}

/**
 * A fresh module for `sapi` ('cli' or 'cgi'). `stdio` is `[read(Uint8Array) → count, write(bytes),
 * writeError(bytes)]`; `extraIni` is appended to php.ini.
 */
export async function createPhp(sapi, { stdio, extraIni = '', interactive = false }) {
  const factory = host.runAsset(`php/php-${sapi}.js`).default;
  const module = wasmModule(sapi);
  const php = await factory({
    // (The glue overwrites a plain `ENV` option with its own object.)
    preRun: [(m) => Object.assign(m.ENV, { HOME: require('os').homedir(), ...process.env, PHP_BINARY: '/usr/local/bin/php', PHPRC: '/owc', LD_LIBRARY_PATH: '/preload' })],
    shared: { ...processBridge, ...headerBridge },
    locateFile: (name) => `owc-lib:${name}`,
    instantiateWasm(imports, done) {
      done(new WebAssembly.Instance(module, imports), module);
      return {};
    },
    print: () => {},
    printErr: (s) => writeOut(2, Buffer.from(`${s}\n`)),
    triggerStdin(prompt) {
      // `php -a` passes no prompt of its own.
      writeOut(1, Buffer.from(prompt ?? (interactive ? 'php > ' : '')));
      const line = readLine();
      if (line === null && interactive) writeOut(1, Buffer.from('\n'));
      queueMicrotask(() => this.awaitingInput(line));
    },
  });

  const { FS } = php;
  FS.mkdir('/preload');
  for (const name of EXTENSIONS) FS.writeFile(`/preload/php-${name}.so`, library(`php-${name}.so`));
  FS.mkdir('/owc');
  FS.writeFile(PRELUDE, prelude);
  FS.writeFile(ROUTER, router);
  FS.writeFile('/owc/php.ini', ini(extraIni));
  if (process.argv[1]?.endsWith('/composer')) FS.writeFile(COMPOSER, host.loadAsset('php/composer.phar'));
  mountContainer(FS, process.cwd());

  // Emscripten's terminal devices work a byte at a time; go to the descriptors directly instead.
  const [read, write, error] = stdio;
  const view = (buffer, offset, length) => new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
  const ops = [
    { read: (stream, buffer, offset, length) => read(view(buffer, offset, length)) },
    // A CGI response is what goes to fd 1 itself; php://stdout duplicates it, and means the terminal.
    { write: (stream, buffer, offset, length) => ((stream.fd === 1 ? write : (b) => writeOut(1, b))(view(buffer, offset, length).slice()), length) },
    { write: (stream, buffer, offset, length) => (error(quiet(view(buffer, offset, length).slice())), length) },
  ];
  ops.forEach((o, fd) => {
    const stream = FS.getStream(fd);
    stream.stream_ops = o;
    if (!tty.isatty(fd)) stream.tty = null;
  });
  return php;
}
