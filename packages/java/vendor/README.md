# Vendored files

TeaVM's compiler for browsers, [teavm-javac](https://github.com/konsoletyper/teavm-javac): OpenJDK's
`javac` and the TeaVM 0.17.0 compiler, compiled to WebAssembly by TeaVM. Downloaded on 2026-12-24.

| File | Source | sha256 |
| --- | --- | --- |
| `compiler.wasm` | https://teavm.org/playground/4/compiler.wasm | `f266a67498ca3ac190be2c447e509ca132494feac5061c4c7e8ddc8fc12c6cbd` |
| `compiler.wasm-runtime.js` | https://teavm.org/playground/4/compiler.wasm-runtime.js | `82975b5e1ee8b97e563974b7906578892a12b1d6c9d7666b93e808884c7ecf91` |
| `compile-classlib-teavm.bin` | https://teavm.org/playground/4/compile-classlib-teavm.bin | `b97852e0294463ad1ab4854391b92d74bed421e8af34e024c9ee803d385a73c9` |
| `runtime-classlib-teavm.bin` | https://teavm.org/playground/4/runtime-classlib-teavm.bin | `9527cbab986c4f87cd64eb9eeaa73b44aa035484548103a4df18cea172e8138b` |
| `deobfuscator.wasm` | `org.teavm:teavm-wasm-gc-deobfuscator:0.17.0` on Maven Central | `c471d927a3d049f1b3717d467d3ca1fc960e962c32d8ba75d99ccbb5e3761bf1` |

The files are unmodified. The build changes copies of them:

- `scripts/compiler-fixes.mjs` changes a few bytes of `compiler.wasm`: upstream fixes for wrong code,
  complete error messages, and going on when a class is missing. It stops the build if the file is
  not the one above.
- `scripts/classlib.mjs` adds the classes in `src/classlib` to the two class library archives.

`/playground/4/` is the version that teavm.org's own playground uses. The older `/2/` and `/3/` fail
on `String.format("%.2f")`. TeaVM 0.17.1 has the fixes, but no build for browsers was published at
the time. When there is one, replace the files, delete `compiler-fixes.mjs`, and compare the
classes in `src/classlib/teavm`, which are changed copies of TeaVM 0.17.0's, with the new ones.

## Licences

Texts are in `licenses/`, and copied to `dist/`.

- TeaVM: Apache-2.0. Its class library contains code of Apache Harmony (Apache-2.0), ThreeTen
  backport (BSD-3-Clause) and JZlib (BSD-3-Clause), its compiler ASM (BSD-3-Clause) and Rhino
  (MPL-2.0, source: https://github.com/mozilla/rhino).
- javac: GPL-2.0 with the Classpath Exception. Source: https://github.com/openjdk/jdk25u, revision
  `6c48f4ed707bf0b15f9b6098de30db8aae6fa40f`, built by the scripts in https://github.com/konsoletyper/teavm-javac.
