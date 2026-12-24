# @openwebcontainer/python

Python 3.14 for [OpenWebContainer](https://github.com/jamiephan/openwebcontainer): CPython compiled to
WebAssembly by [Pyodide](https://pyodide.org), with the real `pip`. It runs in the browser, on the
container's files, sockets and processes.

```sh
npm install @openwebcontainer/nodejs @openwebcontainer/python
```

```js
import { WebContainer } from '@openwebcontainer/nodejs';
import { python } from '@openwebcontainer/python';

const container = await WebContainer.boot({ languages: [python()] });
await container.spawn('python', ['main.py']);
```

This adds the commands `python`, `python3`, `pip` and `pip3`. Nothing is downloaded until one of them runs.

## Options

| Option | Default | |
| --- | --- | --- |
| `baseUrl` | next to the module | Directory that serves this package's `dist` files, if your bundler does not copy them |
| `assets` | | URLs of single files, such as `{ 'pip.zip': '/py/pip.zip' }` |
| `indexUrl` | `https://pypi.org/simple` | Package index for `pip` |
| `packagesUrl` | Pyodide's release on jsDelivr | Directory with the wheels of the Pyodide distribution |

## What works

- `python` with a script, `-c`, `-m`, standard input or the interactive prompt; `input()`, exit codes, tracebacks.
- `pip install`, `-r requirements.txt`, `uninstall`, `list`, `freeze`, `show`. Packages go to
  `/usr/local/lib/python3.14/site-packages` in the container, and their commands to `/usr/local/bin`.
- Packages in pure Python, and compiled ones that have a WebAssembly wheel on PyPI or in the Pyodide
  distribution: NumPy, pandas, Pydantic and many more.
- `socket`, `select`, `selectors`, `asyncio`, `socketserver`, `http.server` and what is built on them, such as
  Django and Flask (with their reloaders), FastAPI on uvicorn, and Streamlit. Servers get a preview URL.
- `urllib.request`, `http.client`, `requests` and `httpx`, to servers in the container and to the web.
- `subprocess`, `os.system()` and `asyncio` subprocesses, with any command of the container.
- `sqlite3`, `ctypes`, `lzma`, `bz2`, `zlib`, `compression.zstd`, `zoneinfo`, `unittest`, `json.tool`.

## Limits

- **No threads.** `threading.Thread.start()` raises `RuntimeError`. Executors, `asyncio.to_thread()`,
  `ThreadingHTTPServer` and FastAPI's plain `def` handlers run their work in the calling thread instead, one
  thing after another.
- **No `multiprocessing` processes** and no `os.fork()`; use `subprocess`. `uvicorn --reload` and `--workers`
  need them, so they stop with an error.
- **No `venv`**, `tkinter`, `curses` or `readline`. The container is already an isolated environment.
- Requests to the web go through the browser. The whole response is read before the program gets any of it,
  nothing else in the process runs meanwhile, and hosts without CORS need the OpenWebContainer proxy. Only
  HTTP and HTTPS work, so there are no connections to databases on the web.
- TLS is the browser's: `ssl` contexts are accepted, but certificates and `verify=False` have no effect.
  Servers can't use TLS.
- Previews are shown in a frame, which Django forbids unless `X_FRAME_OPTIONS = 'SAMEORIGIN'` is set.
- No UDP and no Unix sockets.
- Ctrl+C ends the program; there is no `KeyboardInterrupt`. Handlers of `signal.signal()` are not called for
  signals from other processes.
- `select()` always reports standard input as readable.
- `pip` skips source distributions unless you pass `--no-binary`, and can build only those without
  compiled code. That takes about half a minute.

## Licences

This package's own code is MIT. `dist/` also contains, with their licence texts in `dist/licenses/`:

- [Pyodide](https://github.com/pyodide/pyodide) 314.0.8 (MPL-2.0)
- [CPython](https://github.com/python/cpython) 3.14.2 (PSF licence) and the software it includes
- [pip](https://github.com/pypa/pip) 26.3.1 (MIT); `pip.zip` has the licences of the libraries in it
- [tzdata](https://github.com/python/tzdata) 2026.6 (Apache-2.0), the time zones
- Libraries linked into `pyodide.asm.wasm`: Emscripten and compiler-rt, libc++ (MIT, Apache-2.0 with LLVM
  exception), musl (MIT), libffi (MIT), Zstandard (BSD-3-Clause), bzip2, zlib, liblzma and SQLite (public domain)

`pyodide.asm.js` and `stdlib.zip` are modified copies. The changes are listed and explained in
[`build.mjs`](https://github.com/jamiephan/openwebcontainer/blob/main/packages/python/build.mjs), which applies
them to the files of the `pyodide` npm package.
