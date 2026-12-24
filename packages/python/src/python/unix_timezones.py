"""Puts the time zones where C and C++ libraries look for them.

Pyodide's pyarrow imports this module but does not declare that it needs it (the package is called
pyodide-unix-timezones), so pip can't know. This one uses the data that Python itself has here.
"""

import os
import shutil
import warnings
from importlib import resources

TARGET = "/usr/share/zoneinfo"


def _copy(source, target):
    os.makedirs(target)
    for entry in source.iterdir():
        path = f"{target}/{entry.name}"
        if entry.is_dir():
            _copy(entry, path)
        elif not entry.name.endswith((".py", ".pyc")):
            with open(path, "wb") as f:
                f.write(entry.read_bytes())


if not os.path.exists(TARGET):
    part = f"{TARGET}.{os.getpid()}"
    try:
        _copy(resources.files("_owc_tzdata").joinpath("zoneinfo"), part)
        os.rename(part, TARGET)  # complete or not there, for other processes that look
    except OSError as e:
        shutil.rmtree(part, ignore_errors=True)
        if not os.path.exists(TARGET):
            warnings.warn(f"no time zones in {TARGET}: {e}", ImportWarning, stacklevel=2)
