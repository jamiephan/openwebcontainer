// Builds the Python package (see scripts/languages.mjs):
//   pyodide.asm.js/.wasm  Pyodide's interpreter, with two hooks added
//   stdlib.zip            Python's standard library, adapted (below) and compiled to bytecode
//   pip.zip               pip from PyPI, compiled to bytecode
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const PIP = {
  url: 'https://files.pythonhosted.org/packages/81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/pip-26.3.1-py3-none-any.whl',
  sha256: '5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb',
};
const TZDATA = {
  url: 'https://files.pythonhosted.org/packages/0a/66/9a06c2227fedfd4919f0eaaa8b94377d9730882a7e4f95823c9a331ab5e1/tzdata-2026.6-py2.py3-none-any.whl',
  sha256: '0a10eec6e13ef16b627fabed9a5f2ba61a62b1c67f327305f4e7e412a70b4aec',
};

/** Replace texts that must be there: a new Pyodide version that changes them has to fail the build. */
function edit(name, source, edits) {
  for (const [from, to] of edits) {
    if (source.split(from).length !== 2) throw new Error(`${name}: expected exactly one ${JSON.stringify(from.slice(0, 80))}`);
    source = source.replace(from, () => to);
  }
  return source;
}

const heap = ['HEAP8', 'HEAPU8', 'HEAP16', 'HEAP32', 'HEAPU32'].map((h) => `get ${h}(){return ${h}}`).join(',');
const EMSCRIPTEN_EDITS = [
  // The container's process looks like Node.js, but this is a web worker.
  ['var ENVIRONMENT_IS_WORKER=!!globalThis.WorkerGlobalScope;', 'var ENVIRONMENT_IS_WORKER=true;'],
  ['var ENVIRONMENT_IS_NODE=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer";', 'var ENVIRONMENT_IS_NODE=false;'],
  ['FS.preloadFile=FS_preloadFile;FS.staticInit();', 'FS.preloadFile=FS_preloadFile;Module["owcSetup"]({FS,MEMFS,TTY,ERRNO_CODES,mmapAlloc});FS.staticInit();'],
  ['wasmExports=await (createWasm());run();', `Module["owcImports"]({SOCKFS,PIPEFS,DNS,wasmImports,readSockaddr,writeSockaddr,${heap}});wasmExports=await (createWasm());run();`],
];

/** Changes to the standard library, for a system with processes and sockets but no threads. */
const STDLIB_EDITS = {
  'subprocess.py': [
    ['_can_fork_exec = sys.platform not in {"emscripten", "wasi", "ios", "tvos", "watchos"}', '_can_fork_exec = True'],
    ['from _posixsubprocess import fork_exec as _fork_exec', 'from _owc import fork_exec as _fork_exec'],
    ['            waitpid = os.waitpid\n', '            from _owc import waitpid\n'],
  ],
  'threading.py': [
    ['_start_joinable_thread = _thread.start_joinable_thread\n', `def _start_joinable_thread(*args, **kwargs):
    raise RuntimeError("can't start new thread: Python in the browser has a single thread")

`],
  ],
  'socket.py': [
    // Left out of Pyodide's _socket. Setting it has no effect: a port is free once its server is gone.
    ['import _socket\nfrom _socket import *\n', 'import _socket\n_socket.SO_REUSEADDR = 2\nfrom _socket import *\n'],
    ['    socketpair = _fallback_socketpair\n', '    from _owc import socketpair\n'],
    ['    def close(self):\n        # This function', `    def setsockopt(self, level, name, *value):
        self.getsockopt(level, name)  # options are accepted and have no effect

    def shutdown(self, how):
        from _owc import shutdown
        shutdown(self.fileno(), how)

    def close(self):
        # This function`],
  ],
  // The time zones that a system has in /usr/share/zoneinfo. An installed tzdata comes first.
  'zoneinfo/_common.py': [
    [`def load_tzdata(key):
    from`, `def load_tzdata(key):
    try:
        return _load_tzdata(key, "tzdata")
    except ZoneInfoNotFoundError:
        return _load_tzdata(key, "_owc_tzdata")


def _load_tzdata(key, package):
    from`],
    ['".".join(["tzdata.zoneinfo"]', '".".join([f"{package}.zoneinfo"]'],
    [`        import sys
        if "tzdata" not in sys.modules:
            raise ZoneInfoNotFoundError(
               f"No time zone found with key {key}. \\n"
                " On Pyodide you must do pyodide.loadPackage('tzdata')"
                " package before you use zoneinfo.")
`, ''],
  ],
  'zoneinfo/_tzpath.py': [
    [`    try:
        zones_file = resources.files("tzdata").joinpath("zones")
`, `    try:
        try:
            zones_file = resources.files("tzdata").joinpath("zones")
        except ImportError:
            zones_file = resources.files("_owc_tzdata").joinpath("zones")
`],
  ],
  'hashlib.py': [
    ['    from _hashlib import pbkdf2_hmac\n', '    from _owc_kdf import pbkdf2_hmac\n'],
    ['    from _hashlib import scrypt  # noqa: F401\n', '    from _owc_kdf import scrypt  # noqa: F401\n'],
  ],
  // One request after another, which also means that a connection can't be kept waiting for the next.
  'socketserver.py': [
    [`        if self.block_on_close:
            vars(self).setdefault('_threads', _Threads())
        t = threading.Thread(target = self.process_request_thread,
                             args = (request, client_address))
        t.daemon = self.daemon_threads
        self._threads.append(t)
        t.start()
`, '        self.process_request_thread(request, client_address)\n'],
  ],
  'http/server.py': [
    [`        self.handle_one_request()
        while not self.close_connection:
            self.handle_one_request()
`, '        self.handle_one_request()\n'],
  ],
  'concurrent/futures/thread.py': [
    [`            f = _base.Future()
            task = self._resolve_work_item_task(fn, args, kwargs)
            w = _WorkItem(f, task)

            self._work_queue.put(w)
            self._adjust_thread_count()
            return f
`, `        # Without threads, the work is done here and now.
        f = _base.Future()
        task = self._resolve_work_item_task(fn, args, kwargs)
        if not hasattr(self, '_context'):
            self._context = self._create_worker_context()
            self._context.initialize()
        _WorkItem(f, task).run(self._context)
        return f
`],
  ],
  'asyncio/base_events.py': [
    [`        thread = threading.Thread(target=self._do_shutdown, args=(future,))
        thread.start()
`, '        self._do_shutdown(future)\n'],
    ['        else:\n            thread.join()\n', ''],
  ],
  'multiprocessing/process.py': [
    [`        Start child process
        '''
`, `        Start child process
        '''
        raise NotImplementedError("multiprocessing can't start processes in the browser; use subprocess")
`],
  ],
  'asyncio/unix_events.py': [
    [`        thread = threading.Thread(target=self._do_waitpid,
                                  name=f"asyncio-waitpid-{next(self._pid_counter)}",
                                  args=(loop, pid, callback, args),
                                  daemon=True)
        self._threads[pid] = thread
        thread.start()
`, `
        def look():
            try:
                done, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                returncode = 255
            else:
                if not done:
                    loop.call_later(0.01, look)
                    return
                returncode = waitstatus_to_exitcode(status)
            callback(pid, returncode, *args)

        loop.call_soon(look)
`],
  ],
  // Pyodide starts with an event loop that belongs to the browser's; programs here use CPython's own.
  'pyodide/__init__.py': [
    [`from .webloop import _initialize_event_loop

_initialize_event_loop()
del _initialize_event_loop
`, ''],
  ],
  // Pyodide's core imports asyncio, a quarter of the time that Python takes to start, to have it ready for
  // awaiting promises. Load it when it is used.
  '_pyodide/__init__.py': [
    ['from . import _base, _importhook\n', `import sys as _sys
from types import ModuleType as _ModuleType


class LazyAsyncio(_ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        import asyncio
        return getattr(asyncio, name)


if "asyncio" not in _sys.modules:
    _sys.modules["asyncio"] = LazyAsyncio("asyncio")

from . import _base, _importhook
`],
  ],
};

/** Download once, into the build cache. */
async function download({ url, sha256 }, cache) {
  const file = path.join(cache, path.basename(url));
  if (!existsSync(file)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    mkdirSync(cache, { recursive: true });
    writeFileSync(file, new Uint8Array(await r.arrayBuffer()));
  }
  const data = readFileSync(file);
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error(`${file} does not have the expected checksum`);
  return data;
}

export default async function build({ pkg, dist, root, common }) {
  const require = createRequire(path.join(pkg, 'package.json'));
  const pyodideDir = path.dirname(require.resolve('pyodide/package.json'));
  const { version } = JSON.parse(readFileSync(path.join(pyodideDir, 'package.json')));
  const src = (f) => path.join(pkg, 'src', f);
  const out = (f) => path.join(dist, f);

  // ------------------------------------------------------------------------- interpreter
  const asm = readFileSync(path.join(pyodideDir, 'pyodide.asm.mjs'), 'utf8');
  writeFileSync(out('pyodide.asm.js'), edit('pyodide.asm.mjs', asm, EMSCRIPTEN_EDITS));
  cpSync(path.join(pyodideDir, 'pyodide.asm.wasm'), out('pyodide.asm.wasm'));

  const lock = JSON.parse(readFileSync(path.join(pyodideDir, 'pyodide-lock.json')));
  const wheels = Object.values(lock.packages).filter((p) => p.file_name.endsWith('.whl') && !p.name.endsWith('-tests')).map((p) => [p.file_name, p.sha256]);
  writeFileSync(out('packages.json'), JSON.stringify({ base: `https://cdn.jsdelivr.net/pyodide/v${version}/full/`, wheels }));

  // -------------------------------------------------------- standard library and pip, with bytecode
  // Compiled by the same interpreter that will load it, running in Node.js.
  const { loadPyodide } = await import(pathToFileURL(path.join(pyodideDir, 'pyodide.mjs')));
  const py = await loadPyodide({ indexURL: pyodideDir });
  py.FS.writeFile('/tmp/stdlib.zip', readFileSync(path.join(pyodideDir, 'python_stdlib.zip')));
  py.FS.writeFile('/tmp/pip.whl', await download(PIP, path.join(root, 'node_modules/.cache/owc-python')));
  py.FS.writeFile('/tmp/tzdata.whl', await download(TZDATA, path.join(root, 'node_modules/.cache/owc-python')));
  const edits = {};
  for (const f of readdirSync(src('python'))) edits[f] = readFileSync(src(`python/${f}`), 'utf8');
  const read = (name) => py.runPython(`import zipfile; zipfile.ZipFile('/tmp/stdlib.zip').read(${JSON.stringify(name)}).decode()`);
  for (const [name, changes] of Object.entries(STDLIB_EDITS)) edits[name] = edit(name, read(name), changes);
  // Pyodide's own package installer, replaced by pip
  edits['pyodide/_package_loader.py'] = `class _Path:
    def __init__(self, path):
        self.path = path

    def __str__(self):
        return self.path


SITE_PACKAGES = _Path("/usr/local/lib/python3.14/site-packages")
DSO_DIR = _Path("/usr/local/lib")
`;
  edits['_owc_ssl_constants.py'] = read('_ssl.py');
  py.FS.writeFile('/tmp/edits.json', JSON.stringify(edits));
  py.runPython(readFileSync(path.join(pkg, 'scripts/pack.py'), 'utf8'));
  for (const f of ['stdlib.zip', 'pip.zip']) writeFileSync(out(f), py.FS.readFile(`/tmp/out/${f}`));

  // ------------------------------------------------------------------------------ JavaScript
  const script = { ...common, format: 'cjs', external: ['node:*', 'owc:host'] };
  const thread = await esbuild({ ...script, entryPoints: [src('child-thread.js')], write: false });
  await esbuild({
    ...script,
    entryPoints: [src('launcher.js')],
    outfile: out('launcher.js'),
    define: {
      ...common.define,
      OWC_CHILD_THREAD: JSON.stringify(thread.outputFiles[0].text),
      OWC_BUILD: JSON.stringify({ stdlib: statSync(out('stdlib.zip')).size, pip: statSync(out('pip.zip')).size, buildId: version }),
    },
  });
  cpSync(src('index.js'), out('index.js'));
  cpSync(src('index.d.ts'), out('index.d.ts'));
  cpSync(path.join(pkg, 'licenses'), out('licenses'), { recursive: true });
}
