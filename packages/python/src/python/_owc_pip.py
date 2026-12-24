"""Settings for pip, which itself is unmodified."""

import os
import sys


def configure():
    defaults = {
        # Nothing can be compiled here, so only consider versions that have a wheel. Without this pip
        # picks the newest version even if an older one has a WebAssembly wheel.
        "PIP_ONLY_BINARY": ":all:",
        # Packages with native code that are not on PyPI for this platform
        "PIP_FIND_LINKS": "/usr/local/lib/pyodide-packages.html",
        # Compiling all of a large package takes longer than installing it. Python compiles what a
        # program imports, and keeps the result.
        "PIP_COMPILE": "0",
        # The animated bar is drawn by a thread.
        "PIP_PROGRESS_BAR": "off",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        "PIP_NO_CACHE_DIR": "1",
        "PIP_ROOT_USER_ACTION": "ignore",
        "PIP_NO_INPUT": "" if sys.stdin and sys.stdin.isatty() else "1",
    }
    if any(a.startswith("--no-binary") for a in sys.argv):
        del defaults["PIP_ONLY_BINARY"]
    for name, value in defaults.items():
        if value:
            os.environ.setdefault(name, value)
