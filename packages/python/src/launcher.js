// The `python` and `pip` commands: CPython (Pyodide's build) in a process of the container.
//
// Pyodide is started the way its own command line tool does it: Python's main() gets the real
// arguments, so options, `-c`, `-m`, scripts, stdin and the REPL are CPython's own. Files, sockets,
// terminals and child processes are the container's (vfs.js, sockets.js, stdio.js, children.js).
import process from 'node:process';
import { assetUrl, loadAsset, sleep } from 'owc:host';
import { Children, forkExec, kill } from './children.js';
import { pbkdf2Sync, scryptSync } from './kdf.js';
import { installSockets } from './sockets.js';
import { installStdio } from './stdio.js';
import { installVfs } from './vfs.js';

/* global OWC_BUILD */
const LIB = '/usr/local/lib';
const { stdlib, pip, buildId } = OWC_BUILD; // sizes of the zip files, set by build.mjs

// The browser's import(), which caches compiled code. The container redirects import() to its own
// module loader wherever it recognizes one; the comment keeps it from doing so.
const nativeImport = new Function('url', 'return import/**/(url)');

const hex = (text) => Buffer.from(text, 'hex');

/** The wasm module. Streaming lets the browser cache the compiled code between processes. */
async function compile() {
  try {
    return await WebAssembly.compileStreaming(globalThis.__owc_nativeFetch(assetUrl('python/pyodide.asm.wasm')));
  } catch {
    // e.g. served without the application/wasm type
    return WebAssembly.compile(loadAsset('python/pyodide.asm.wasm'));
  }
}

/** Links to the wheels of the Pyodide distribution, for pip's --find-links. */
function packageLinks() {
  const { base, wheels } = JSON.parse(new TextDecoder().decode(loadAsset('python/packages.json')));
  const url = process.env.PYODIDE_PACKAGES_URL || base;
  return new TextEncoder().encode(wheels.map(([file, sha]) => `<a href="${url.replace(/\/?$/, '/')}${file}#sha256=${sha}">${file}</a>`).join('\n'));
}
const lazy = (size, load) => ({ size, load });

async function main() {
  const command = process.argv[1].split('/').pop();
  const args = process.argv.slice(2);
  if (command.startsWith('pip')) args.unshift('-m', 'pip');

  const wasm = compile();
  const { default: createModule } = await nativeImport(assetUrl('python/pyodide.asm.js'));

  const children = new Children();
  let terminal;
  let em;
  let net;
  let exitCode;
  const env = { ...process.env, PYTHONINSPECT: process.env.PYTHONINSPECT ?? '' };
  env.HOME ??= '/home';

  const settings = {
    thisProgram: '/usr/local/bin/python3',
    arguments: args,
    noImageDecoding: true,
    noAudioDecoding: true,
    print: (s) => process.stdout.write(`${s}\n`),
    printErr: (s) => process.stderr.write(`${s}\n`),
    onExit: (code) => void (exitCode = code),
    locateFile: (name) => name,
    preRun: [
      (m) => {
        m.API.pyVersionTuple = [3, 14, 2];
        m.API.sitePackages = `${LIB}/python3.14/site-packages`;
        Object.assign(m.ENV, env);
        m.FS.chdir(process.cwd());
      },
    ],
    // The seams that build.mjs adds to Emscripten's code
    owcSetup(internals) {
      em = internals;
      installVfs(em, {
        [`${LIB}/python314.zip`]: lazy(stdlib, () => loadAsset('python/stdlib.zip')),
        [`${LIB}/pip.zip`]: lazy(pip, () => loadAsset('python/pip.zip')),
        // The size is only an upper bound; reading stops at the end of the data.
        [`${LIB}/pyodide-packages.html`]: lazy(1 << 20, packageLinks),
      });
      terminal = installStdio(em);
    },
    owcImports(internals) {
      Object.defineProperties(em, Object.getOwnPropertyDescriptors(internals));
      net = installSockets(em, children, process.env.HOSTNAME || 'openwebcontainer');
    },
    async instantiateWasm(imports, done) {
      const error = Symbol('error');
      imports.env.Jsv_GetError_import = () => error;
      imports.env.JsvError_Check = (v) => v === error;
      const module = await wasm;
      done(await WebAssembly.instantiate(module, imports), module);
    },
    API: {
      config: { jsglobals: globalThis, env, args, packages: [], enableRunUntilComplete: false, BUILD_ID: buildId, fullStdLib: false },
      runtimeEnv: {
        IN_NODE: false, IN_NODE_COMMONJS: false, IN_NODE_ESM: false, IN_BUN: false, IN_DENO: false, IN_SHELL: false, IN_SAFARI: false, IN_WORKERD: false,
        IN_BROWSER: true, IN_BROWSER_MAIN_THREAD: false, IN_BROWSER_WEB_WORKER: true,
      },
    },
  };

  // Python's exit code, whether it comes from main() (`--version`, bad options) or from the program.
  const exit = (code) => {
    terminal?.resetTty();
    process.exit(code);
  };
  let module;
  try {
    module = await createModule(settings);
  } catch (e) {
    if (e?.name === 'ExitStatus') exit(e.status);
    throw e;
  }
  if (exitCode !== undefined) exit(exitCode);

  const python = module.API.finalizeBootstrap();
  python._api._pyodide._importhook.register_js_module('_owc_host', {
    pid: process.pid,
    ppid: process.ppid,
    sleep: (ms) => sleep(ms),
    kill,
    forkExec: (request) => forkExec(em, children, JSON.parse(request)),
    waitpid: (pid, block) => children.wait(pid, block),
    socketpair: net.socketpair,
    shutdown: net.shutdown,
    isRemote: net.isRemote,
    pbkdf2(hash, password, salt, iterations, length) {
      try {
        return pbkdf2Sync(hex(password), hex(salt), iterations, length, hash).toString('hex');
      } catch {
        return ''; // a hash that Python has and the container has not
      }
    },
    scrypt: (password, salt, length, N, r, p) => scryptSync(hex(password), hex(salt), length, { N, r, p }).toString('hex'),
  });
  python._api.rawRun('import _owc; _owc.install()');
  let code;
  try {
    code = module._run_main();
    // The end of Py_RunMain, which Pyodide leaves out: exit handlers and flushing the output
    if (module._Py_FinalizeEx() < 0) code = 120;
  } catch (e) {
    if (e?.name !== 'ExitStatus') throw e;
    code = e.status;
  }
  exit(code);
}

main().catch((e) => {
  process.stderr.write(`python: ${e?.stack ?? e}\n`);
  process.exit(1);
});
