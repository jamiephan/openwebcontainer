"""Run by build.mjs in Pyodide: writes stdlib.zip and pip.zip with bytecode next to the sources."""

import importlib.util
import json
import marshal
import os
import zipfile


def read(source):
    with zipfile.ZipFile(source) as z:
        return {info.filename: z.read(info) for info in z.infolist() if not info.is_dir()}


def pack(files, target, prefix, edits=None):
    for name, text in (edits or {}).items():
        files[name] = text.encode()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, data in sorted(files.items()):
            def put(name, data):
                # A fixed date keeps builds reproducible.
                info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                z.writestr(info, data)

            put(name, data)
            if name.endswith(".py"):
                try:
                    code = compile(data, f"{prefix}/{name}", "exec", dont_inherit=True, optimize=0)
                except SyntaxError:
                    continue
                # An "unchecked" .pyc: loaded without comparing it with the source.
                header = importlib.util.MAGIC_NUMBER + (1).to_bytes(4, "little") + bytes(8)
                put(name + "c", header + marshal.dumps(code))


os.makedirs("/tmp/out", exist_ok=True)
with open("/tmp/edits.json") as f:
    edits = json.load(f)
stdlib = read("/tmp/stdlib.zip")
stdlib |= {f"_owc_{name}": data for name, data in read("/tmp/tzdata.whl").items() if name.startswith("tzdata/")}
pack(stdlib, "/tmp/out/stdlib.zip", "/usr/local/lib/python314.zip", edits)
pack(read("/tmp/pip.whl"), "/tmp/out/pip.zip", "/usr/local/lib/pip.zip")
