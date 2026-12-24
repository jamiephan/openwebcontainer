"""What CPython needs to know about the container, set up before the program starts.

The system calls below the standard library are implemented in JavaScript (src/*.js). This module
covers the rest: processes, sleeping, and packages that insist on threads.
"""

import errno
import json
import os
import posix
import signal
import sys
import time

host = None  # the launcher's functions, set by install()
PIP = "/usr/local/lib/pip.zip"


def _check(result, *filename):
    if result < 0:
        raise OSError(-result, os.strerror(-result), *filename)
    return result


# ---------------------------------------------------------------------------- processes

def fork_exec(args, executables, close_fds, pass_fds, cwd, env, p2cread, p2cwrite, c2pread,
              c2pwrite, errread, errwrite, errpipe_read, errpipe_write, restore_signals,
              start_new_session, process_group, *ids_and_umask):
    """_posixsubprocess.fork_exec, which subprocess.Popen starts children with."""
    if ids_and_umask and callable(ids_and_umask[-1]):
        raise NotImplementedError("preexec_fn is not supported: there is no fork()")
    args = [os.fsdecode(a) for a in args]
    # Several candidates mean that the name is looked up on PATH, which the container does.
    file = os.fsdecode(executables[0]) if len(executables) == 1 else args[0]
    env = os.environb.items() if env is None else (e.partition(b"=")[::2] for e in env)
    env = {os.fsdecode(k): os.fsdecode(v) for k, v in env}
    cwd = os.getcwd() if cwd is None else os.path.abspath(os.fsdecode(cwd))
    if not os.path.isdir(cwd):
        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), cwd)
    request = {
        "file": file, "args": args[1:], "cwd": cwd, "env": env,
        "fds": [p2cread, c2pwrite, errwrite],
        "detached": bool(start_new_session) or process_group == 0,
    }
    return _check(host.forkExec(json.dumps(request)), args[0])


def waitpid(pid, options):
    if host is None:  # Popen.__del__ while the interpreter shuts down
        return 0, 0
    result = host.waitpid(pid, not options & os.WNOHANG)
    if not result:
        raise ChildProcessError(errno.ECHILD, os.strerror(errno.ECHILD))
    return tuple(result)


def wait():
    return waitpid(-1, 0)


def kill(pid, sig):
    if pid == host.pid and callable(signal.getsignal(sig) if sig else None):
        signal.raise_signal(sig)
    elif not host.kill(pid, int(sig)):
        raise ProcessLookupError(errno.ESRCH, os.strerror(errno.ESRCH))


def killpg(pgid, sig):
    kill(-pgid, sig)


def system(command):
    import subprocess
    try:
        code = subprocess.Popen(command, shell=True).wait()
        return code << 8 if code >= 0 else -code
    except FileNotFoundError:
        return 127 << 8


def _no_fork(*args):
    raise OSError(errno.ENOSYS, "fork() is not available in the browser; use subprocess")


# --------------------------------------------------------------------------------- time

def sleep(seconds):
    if seconds < 0:
        raise ValueError("sleep length must be non-negative")
    sys.stdout and sys.stdout.isatty() and sys.stdout.flush()
    host.sleep(float(seconds) * 1000)


# ------------------------------------------------------------------------------ sockets

def socketpair(family=None, type=None, proto=0):
    import socket
    kind = socket.SOCK_STREAM if type is None else type
    a, b = host.socketpair(int(kind))
    return tuple(socket.socket(socket.AF_INET, kind, proto, fileno=fd) for fd in (a, b))


def shutdown(fd, how):
    _check(host.shutdown(fd, how))


# ----------------------------------------------------------------------------- packages

class _PatchedLoader:
    """A module's own loader, plus a change to the module once it is loaded."""

    def __init__(self, loader, patch):
        self._loader = loader
        self._patch = patch

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        module.__loader__ = module.__spec__.loader = self._loader
        self._loader.exec_module(module)
        self._patch(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _Patches:
    """Import hook: adjusts packages that would otherwise start threads or fork."""

    patches = {
        "anyio._backends._asyncio": "_patch_anyio",
        "urllib3.contrib.emscripten": "_patch_urllib3",
        "pip._vendor.urllib3.contrib.emscripten": "_patch_urllib3",
        "pip._vendor.distlib.scripts": "_patch_distlib",
        "django.utils.autoreload": "_patch_django",
        "streamlit.runtime.scriptrunner.script_runner": "_patch_streamlit_runner",
        "streamlit.web.bootstrap": "_patch_streamlit_bootstrap",
        "werkzeug._reloader": "_patch_werkzeug_reloader",
        "werkzeug.serving": "_patch_werkzeug_serving",
    }

    @classmethod
    def find_spec(cls, name, path=None, target=None):
        if name == "pip":
            return cls._find_pip()
        patch = cls.patches.get(name)
        if not patch:
            return None
        from importlib.machinery import PathFinder
        spec = PathFinder.find_spec(name, path, target)
        if spec and spec.loader:
            spec.loader = _PatchedLoader(spec.loader, globals()[patch])
        return spec

    @staticmethod
    def _find_pip():
        # The bundled pip comes after one that was installed with `pip install --upgrade pip`.
        from importlib.machinery import PathFinder
        spec = PathFinder.find_spec("pip")
        if spec is None and PIP not in sys.path:
            sys.path.append(PIP)
            spec = PathFinder.find_spec("pip")
        import _owc_pip
        _owc_pip.configure()
        return spec


def _patch_anyio(module):
    """FastAPI and Starlette run plain functions in worker threads; run them in the event loop."""

    @classmethod
    async def run_sync_in_worker_thread(cls, func, args, abandon_on_cancel=False, limiter=None):
        await cls.checkpoint()
        return func(*args)

    module.AsyncIOBackend.run_sync_in_worker_thread = run_sync_in_worker_thread


def _patch_django(module):
    """`runserver` runs the server in a thread and looks for changes in the main one.

    Here the server's own loop does the looking, once a second.
    """
    import socketserver
    import threading
    import traceback
    import types

    def start_django(reloader, main_func, *args, **kwargs):
        module.ensure_echo_on()
        ticker = None
        looked = 0

        def look(thread):
            nonlocal ticker, looked
            if ticker is None:
                # Everything run() does before its loop
                reloader.run_loop = lambda: None
                reloader.run(thread)
                del reloader.run_loop
                ticker = reloader.tick()
            if time.monotonic() - looked >= 1:
                next(ticker)
                looked = time.monotonic()

        def service_actions(server):
            look(threading.current_thread())

        original = socketserver.BaseServer.service_actions
        socketserver.BaseServer.service_actions = service_actions
        reloader.SLEEP_TIME = 0
        try:
            module.check_errors(main_func)(*args, **kwargs)
        except Exception:
            # Such as a syntax error. Start again when a file was changed, also right after this is shown.
            error = traceback.format_exc()
            look(types.SimpleNamespace(is_alive=lambda: False))
            print(error, file=sys.stderr, flush=True)
        finally:
            socketserver.BaseServer.service_actions = original
        del reloader.SLEEP_TIME
        while not reloader.should_stop:
            if ticker is None:
                look(types.SimpleNamespace(is_alive=lambda: False))
            next(ticker)

    module.start_django = start_django


def _patch_streamlit_runner(module):
    """Each run of an app's script gets a thread. Here it is a step of the server's event loop.

    Streamlit does the same for everything else that uses threads when it runs on Pyodide.
    """
    import threading

    def start(self):
        import asyncio
        if self._script_thread is not None:
            raise RuntimeError("ScriptRunner was already started")
        self._script_thread = thread = threading.current_thread()

        def run():
            try:
                self._run_script_thread()
            finally:
                # The thread goes on without the script.
                vars(thread).pop("streamlit_script_run_ctx", None)

        asyncio.get_running_loop().call_soon(run)

    module.ScriptRunner.start = start


def _patch_streamlit_bootstrap(module):
    """On Pyodide, Streamlit expects an event loop that always runs; ours starts with the server."""
    watch = module._install_config_watchers
    started = module._on_server_start
    options = []

    def _on_server_start(server):
        for flags in options:
            watch(flags)
        started(server)

    module._install_config_watchers = options.append
    module._on_server_start = _on_server_start


def _patch_distlib(module):
    """The python3 command is a script here, which an interpreter in "#!" can't be on some systems.
    It can in the container, so pip doesn't need its way around that."""
    module.ScriptMaker._is_shell = lambda self, executable: False


def _patch_urllib3(module):
    """urllib3 replaces its connections on Emscripten because it expects no sockets. We have them."""
    module.inject_into_urllib3 = lambda: None


def _patch_werkzeug_serving(module):
    """With its reloader, the server's socket is inherited by the process that does the serving.
    Processes can't share sockets here, so that process opens its own."""
    original = module.make_server

    def make_server(*args, fd=None, **kwargs):
        return original(*args, **kwargs)

    module.make_server = make_server


def _patch_werkzeug_reloader(module):
    """The reloader runs the server in a thread and looks for changes in the main one.

    Here the server's own loop does the looking, twice a second.
    """
    original = module.run_with_reloader

    def run_with_reloader(main_func, extra_files=None, exclude_patterns=None, interval=1,
                          reloader_type="auto"):
        if os.environ.get("WERKZEUG_RUN_MAIN") != "true":
            getattr(main_func, "__self__", main_func).server_close()
            return original(main_func, extra_files, exclude_patterns, interval, "stat")
        import socketserver
        reloader = module.reloader_loops["stat"](
            extra_files=extra_files, exclude_patterns=exclude_patterns, interval=interval)

        def service_actions(server):
            reloader.run_step()

        with reloader:
            socketserver.BaseServer.service_actions = service_actions
            main_func()

    module.run_with_reloader = run_with_reloader


def _move_prefix():
    """Pyodide's main() sets the prefix to "/"; the container keeps programs in /usr/local."""
    prefix = "/usr/local"

    def move(path):
        path = path.replace("//", "/", 1)
        return prefix + path if path.startswith("/lib/python3") else path

    import site
    sys.prefix = sys.exec_prefix = sys.base_prefix = sys.base_exec_prefix = prefix
    site.PREFIXES[:] = [prefix]
    sys.path[:] = [move(p) for p in sys.path if not p.endswith("/lib-dynload")]
    sys.path_importer_cache.clear()
    sys._stdlib_dir = f"{prefix}/lib/python314.zip"
    for module in list(sys.modules.values()):
        if getattr(module, "__file__", None):
            module.__file__ = move(module.__file__)
        if isinstance(getattr(module, "__path__", None), list):
            module.__path__[:] = map(move, module.__path__)
        spec = getattr(module, "__spec__", None)
        if spec and spec.origin and spec.has_location:
            spec.origin = move(spec.origin)
    packages = f"{prefix}/lib/python3.14/site-packages"
    if packages not in sys.path and not sys.flags.no_site:
        # So that packages installed while the program runs are found
        sys.path.append(packages)


def _writes_bytecode():
    """-B and PYTHONDONTWRITEBYTECODE, which Pyodide always sets."""
    if os.environ.get("PYTHONDONTWRITEBYTECODE"):
        return False
    for arg in sys.orig_argv[1:]:
        if not arg.startswith("-") or arg[:2] in ("-c", "-m", "--"):
            return True
        if "B" in arg and arg[1] not in "WX":
            return False
    return True


def install():
    global host
    import _owc_host as host
    del sys.modules["_owc_host"]  # programs that walk through all modules expect Python ones
    from _pyodide import LazyAsyncio
    if isinstance(sys.modules.get("asyncio"), LazyAsyncio):
        del sys.modules["asyncio"]
    _move_prefix()
    sys.dont_write_bytecode = not _writes_bytecode()
    replace = {
        "waitpid": waitpid, "wait": wait, "kill": kill, "killpg": killpg, "system": system,
        "fork": _no_fork, "forkpty": _no_fork,
        "getpid": lambda: host.pid, "getppid": lambda: host.ppid,
    }
    for name, function in replace.items():
        for module in (posix, os):
            setattr(module, name, function)
    time.sleep = sleep
    sys.meta_path.insert(0, _Patches)
