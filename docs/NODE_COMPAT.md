# Node.js compatibility matrix

OpenWebContainer emulates **Node.js v26.14.0** (LTS "Lithium"): `process.version`, `process.versions`,
`process.release`, `process.features`, `node --version`, the REPL banner and `npm --version` (11.21.3)
all report that release, and `npm install` evaluates `engines.node` against it.

Programs run on the **browser's JavaScript engine** inside Web Workers. Node's builtin modules are
reimplemented on top of the WebAssembly kernel (see [ARCHITECTURE.md](ARCHITECTURE.md)), so
compatibility is about API behaviour, not about running Node's own binaries. Native addons can
never load.

## Legend

| Status | Meaning |
|---|---|
| ✅ Supported | Behaves like Node 26 for practical purposes (output and error codes match). |
| 🟡 Partial | Main API works; listed parts are missing or approximated. |
| 🧩 Stub | Module or API loads and has Node's shape, but does nothing useful in a browser (no-op, empty result, or throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`). |
| ❌ Not supported | `require()` / call fails. |
| 🌐 Engine | Provided by the browser's JS engine. Works when the browser supports it; see [JavaScript built-ins](#javascript-built-ins). |

## Builtin modules

Every module in Node 26's `require('module').builtinModules` (plus the `node:`-only ones):

| Module | Status | Notes |
|---|---|---|
| `assert`, `assert/strict` | ✅ | Ported from Node, including `partialDeepStrictEqual` and the `Assert` class. `CallTracker` is gone, as in Node 26. |
| `async_hooks` | 🟡 | `AsyncLocalStorage` is complete and follows the context across `await`, including `withScope()` and `name` from Node 26. `AsyncResource` works. `createHook()` returns a hook object but its callbacks are never called. |
| `buffer` | ✅ | Includes `isUtf8`, `isAscii`, `isLatin1` (new in Node 23.7), `File`, `Blob`, `resolveObjectURL` (always `undefined`). `SlowBuffer` is gone, as in Node 25+. |
| `child_process` | ✅ | `spawn`, `exec`, `execFile`, `fork` (with IPC, `json` or `advanced` serialization), and the `*Sync` variants. Commands run in the kernel: other Node workers, the shell, npm, or coreutils. |
| `cluster` | 🟡 | `fork()` starts workers with `child_process.fork()`: `isPrimary`/`isWorker`, `cluster.worker`, `workers`, `setupPrimary()`, worker messages and the `fork`/`online`/`message`/`disconnect`/`exit` events work. Servers are not shared through the primary: each worker listens on its own, so only one worker can listen on a given port, and `listening` is never emitted. |
| `console` | ✅ | |
| `constants` | ✅ | Matches Node 26.14.0 (adds `UV_FS_O_*` and `RSA_SSLV23_PADDING`). |
| `crypto` | 🟡 | Hashes, HMAC, PBKDF2, HKDF, scrypt, random APIs (including `randomUUIDv7`), `checkPrime`/`generatePrime`, `webcrypto`/`subtle`, and `KeyObject`/secret keys work. `createCipheriv`/`createDecipheriv` support AES-128/192/256 in ECB, CBC, CFB, OFB, CTR and GCM modes (in JavaScript, synchronous as in Node). Other ciphers, signing and asymmetric keys are partial. Missing: `X509Certificate`, `Certificate`, DH/ECDH classes, `argon2*`, `encapsulate`/`decapsulate`, `createMac`/`getMacs`, `parsePKCS12`. `prng`, `rng`, `pseudoRandomBytes` are gone, as in Node 24+. |
| `dgram` | 🧩 | `createSocket()` throws: browsers have no UDP. |
| `diagnostics_channel` | ✅ | Includes Node 26's `BoundedChannel`/`boundedChannel` and `Channel#withStoreScope`. |
| `dns`, `dns/promises` | 🟡 | `lookup` resolves `localhost` locally and returns a placeholder for other hosts; real connections go through the proxy by hostname. Error-code constants are present. The record resolvers (`resolveMx`, `resolveTxt`, …) are not implemented. |
| `domain` | 🟡 | `create()` and `run()` only. |
| `events` | ✅ | Ported from Node. |
| `fs`, `fs/promises` | ✅ | Sync, callback, promise and stream APIs, plus `watch`/`watchFile`, `cp` and `opendir`, all over the VFS. Node 24–26 additions: `glob`/`globSync`/`fsPromises.glob`, `mkstemp`/`mkstempSync`, `mkdtempDisposable(Sync)`, `openAsBlob(Sync)`, `FileReadStream`/`FileWriteStream`. `fs.F_OK` & co. and `Dirent#path` are gone, as in Node 24. Missing: `Utf8Stream`. Ownership and permissions are not enforced. |
| `http` | ✅ | HTTP/1.1 client and server over virtual TCP. Previews are served through the Service Worker. Node 26 additions: `isValidHeaderName`/`isValidHeaderValue`, `websocketMask`/`websocketUnmask`, `WebSocket`/`CloseEvent`/`MessageEvent`. `setGlobalProxyFromEnv()` is accepted but has no effect, because requests already leave through fetch or the proxy. |
| `http2` | 🧩 | Module surface and constants only. No HTTP/2 transport. |
| `https` | ✅ | Client requests go through fetch or the proxy. A server accepts plain HTTP behind the preview. |
| `inspector`, `inspector/promises` | 🧩 | No debugger. `Session#post` reports an error. Missing: `Network`, `NetworkResources`, `DOMStorage`. |
| `module` | 🟡 | `createRequire`, `isBuiltin`, `builtinModules` (with Node 26's `node:`-prefixed entries), `findPackageJSON`, `stripTypeScriptTypes`, `registerHooks`, `_extensions`/`_resolveFilename` patching (tsx, ts-node, …), and the source-map and compile-cache helpers work. `registerHooks` hooks run for `require()` (and CJS loaded from ESM) but not for static ESM imports. `register()` (async ESM hooks) is accepted but ignored. |
| `net` | ✅ | Virtual TCP between in-container processes. External hosts go through the proxy relay. Unix domain sockets work. Missing: `BoundSocket` (Node 26). |
| `os` | ✅ | Reports a stable Linux x64 machine. |
| `path`, `path/posix`, `path/win32` | ✅ | Ported from Node. |
| `perf_hooks` | 🟡 | The browser's `performance` and observers, plus Node 26's module-level `timerify`/`eventLoopUtilization`. Event-loop utilization always reports idle, and histograms are inert. Missing: `createSlidingWindowHistogram`, `importHistogram`. |
| `process` | ✅ | See [process](#process). |
| `punycode` | ✅ | |
| `querystring` | ✅ | |
| `readline`, `readline/promises` | ✅ | Ported from Node, including terminal line editing. |
| `repl` | 🟡 | Interactive `node` REPL with `.help`/`.exit`. `require('repl')` returns a minimal `{ start }` only while that REPL runs; otherwise it is `undefined`. |
| `sea` (`node:sea`) | ✅ | `isSea()` is `false`. The asset APIs throw `ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION`, which is exactly what Node does outside a SEA. |
| `sqlite` (`node:sqlite`) | ✅ | SQLite 3.54.1, the same version as Node 26.14. It uses the official WebAssembly build, loaded on the first database open (`owc-sqlite3.wasm`, about 860 KB). Databases are real files in the VFS, or `:memory:`. Supported: `DatabaseSync`/`Database`, `StatementSync`/`Statement` (`run`/`get`/`all`/`iterate`/`columns`/`stat`, named and positional parameters, `readBigInts`/`returnArrays`), user-defined functions, aggregate and window functions, `createTagStore`, `limits`, sessions and changesets, `setAuthorizer`, `serialize`/`deserialize`, `backup()`, WAL. Results and error codes match Node 26 (checked case by case). Missing: `createModule` (JavaScript virtual tables) and `loadExtension` (native code). Locking is not enforced across processes, so write one database file from one process at a time. |
| `ffi` (`node:ffi`) | ❌ | Native code cannot be loaded in a browser. |
| `stream`, `stream/promises`, `stream/consumers`, `stream/web` | ✅ | readable-stream v4 (Node's implementation) with Web Streams interop. Node 22.6–25 additions: `duplexPair()` and `consumers.bytes()`. |
| `string_decoder` | ✅ | |
| `sys` | ✅ | Alias of `util`. |
| `test` (`node:test`) | 🟡 | `test`/`describe`/`it`, hooks, `mock.fn`/`mock.method`, `skip`/`todo`/`only`, and Node 26's `expectFailure`/`getTestContext`. Output is spec-style. Missing: `snapshot`, `assert` registry, mock timers, `run()` reporters. `node:test/reporters` is not provided. |
| `timers`, `timers/promises` | ✅ | `Timeout`/`Immediate` with `ref`/`unref`/`refresh`, and `scheduler.wait`/`yield`. `enroll`, `unenroll` and `active` are gone, as in Node 25. |
| `tls` | 🟡 | Client TLS is terminated by the proxy relay, so the socket is already decrypted. A `TLSSocket` over a plain stream exposes Node's internal `JSStreamSocket` wrapper (`_handle._parentWrap`). Node 26 additions: `getCACertificates`/`setDefaultCACertificates` (the store is empty), `getCertificateCompressionAlgorithms`, `DEFAULT_CIPHERS`. No TLS server. |
| `trace_events` | 🧩 | |
| `tty` | ✅ | Kernel TTYs: raw mode, size, and `SIGWINCH`. |
| `url` | ✅ | Ported from Node (WHATWG + legacy). `URLPattern` comes from the engine (🌐). |
| `util`, `util/types` | ✅ | `inspect` is ported from Node. Node 23–26 additions: `debounce`, `throttle` (ported from Node's source), `diff`, `isPartialDeepStrictEqual`, `markPromiseAsHandled`, `convertProcessSignalToExitCode`. `util.isBoolean()` & co., `util.log` and `util.getCallSite` are gone, as in Node 23+. `types.isProxy` is always `false`. |
| `v8` | 🟡 | Heap statistics are approximated from `performance.memory`. `serialize`/`deserialize` round-trip structured clone values (Map, Set, BigInt, typed arrays, Buffer, Error, cycles, …) in their own byte format, not V8's. Missing: the `Serializer`/`Deserializer` classes, profiling (`startCpuProfile`, `startHeapProfile`, …), coverage, `GCProfiler`. |
| `vm` | 🟡 | `Script`, `runIn*Context`, `compileFunction`, `createContext(vm.constants.DONT_CONTEXTIFY)`. A context is a `with` scope over the sandbox object (`this` is the context), not a separate realm. Missing: `vm.Module` / `SourceTextModule`. |
| `wasi` | ✅ | WASI preview1 over the VFS. |
| `worker_threads` | ✅ | Real threads, `SharedArrayBuffer`/`Atomics`, and transferable ports. Node 24–26 additions: `locks` (Web Locks, scoped to the process) and `threadName`. `receiveMessageOnPort` always returns `undefined`. |
| `zlib` | 🟡 | Deflate, gzip, raw and brotli streams and sync APIs (Rust), plus `crc32` and Node 26's `crc32c`. Missing: zstd (`zstdCompress`, …) and Node 26's zip archive API (`ZipFile`, `createZipArchive`, …). |
| `_http_*`, `_tls_*` (internal aliases) | ❌ | Not exposed. |

## TypeScript

* **What runs**: `node app.ts`, `require('./x.cts')`, `import './x.mts'`, a `.ts` file whose
  `package.json` has `"type": "module"`, and a `.ts` file without `"type"`, which is syntax-detected
  like `.js` (as in Node 26). Imports must spell out the extension (`./util.ts`), as in Node.
* **Strip-only**: types are replaced with whitespace, so line and column numbers stay correct. `enum`,
  `namespace` with values and parameter properties need `--experimental-transform-types`. For ES
  modules, that mode applies to the whole container once any process passes the flag.
* **`node_modules`**: TypeScript under `node_modules` is rejected with
  `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, as in Node.
* **Where amaro comes from**: amaro (Node's stripper: SWC compiled to WebAssembly, about 3 MB) is loaded the
  first time a TypeScript file runs. It is taken from the project (`npm i -D amaro`) or a global install
  if one exists, otherwise from `typescript.amaroUrl` (default:
  `https://cdn.jsdelivr.net/npm/amaro@1.3.0/dist/internal.js`). If the direct fetch fails, it retries
  through the owc-proxy. Stripping runs on the host page, and results are cached per file.
* **Turning it off**: pass `WebContainer.boot({ typescript: false })` (then `process.features.typescript`
  is `false`) or run `node --no-experimental-strip-types`.
* **Loader hooks still win**: when tsx, ts-node or a `Module._extensions['.ts']` handler is installed,
  it handles `.ts` files itself, as in Node.

## process

| API | Status | Notes |
|---|---|---|
| `version`, `versions`, `release`, `features`, `config` | ✅ | Node 26.14.0 values. `features.inspector` is `false`. `versions` also has `owc` and `webcontainer`. |
| `argv`, `argv0`, `execArgv`, `execPath`, `env`, `cwd()`, `chdir()`, `umask()`, `title`, `pid`, `ppid` | ✅ | `chdir()` throws `ERR_WORKER_UNSUPPORTED_OPERATION` in worker threads, as in Node. |
| `exit`, `exitCode`, `kill`, signals (`SIGINT`, `SIGTERM`, …) | ✅ | Default signal actions are applied by the kernel. |
| `nextTick`, `hrtime`, `uptime`, `cpuUsage`, `memoryUsage`, `resourceUsage` | 🟡 | CPU and memory figures are approximations. |
| `stdin`, `stdout`, `stderr` | ✅ | TTY or pipe, depending on how the process was spawned. |
| `send`, `disconnect`, `connected` (IPC) | ✅ | For `fork()`ed children. |
| `emitWarning`, `on('warning')`, `--no-warnings`, `noDeprecation` | ✅ | |
| `setUncaughtExceptionCaptureCallback`, `addUncaughtExceptionCaptureCallback`, `uncaughtException`, `unhandledRejection` | ✅ | |
| `getBuiltinModule`, `loadEnvFile`, `finalization`, `ref`/`unref`, `setSourceMapsEnabled`/`sourceMapsEnabled` | ✅ | Source maps are not applied to stack traces. |
| `dlopen` | ❌ | Native addons. |
| `binding` | 🟡 | Only the legacy `process.binding('constants')` (`{ os, fs, crypto, zlib, … }`), read by old `tmp` (in the Prisma CLI) and Emscripten's NODEFS (sharp's WebAssembly build). Other names throw `ERR_INVALID_MODULE`, as Node does for unknown bindings. |
| `report` | 🧩 | Minimal `getReport()`. |
| `permission` | ❌ | No permission model, so it is `undefined`, as when Node runs without `--permission`. |
| `execve` | ❌ | A worker's program image cannot be replaced; throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`. |

## Globals

| Global | Status | Notes |
|---|---|---|
| `global`, `globalThis`, `process`, `Buffer`, `console`, timers, `queueMicrotask`, `structuredClone` | ✅ | |
| `fetch`, `Request`, `Response`, `Headers`, `FormData` | ✅ | `localhost` URLs go to in-container servers; other URLs go through fetch or the owc-proxy. A proxied `Response` reports the upstream `url` and `redirected`, not the proxy URL. |
| `WebSocket`, `EventSource` | 🌐 | The browser's own implementations. |
| `URL`, `URLSearchParams`, `TextEncoder`/`TextDecoder`, `AbortController`, `EventTarget`, `Event`, `MessageChannel`, `BroadcastChannel`, `Blob`, `File`, `crypto`, `CompressionStream`, Web Streams | 🌐 | |
| `URLPattern` | 🌐 | Available when the browser provides it. |
| `navigator` | ✅ | Node's shape: `hardwareConcurrency`, `language(s)`, `platform` (`'Linux x86_64'`), `userAgent` (`'Node.js/26'`), `locks`. |
| `sessionStorage`, `localStorage`, `Storage` | ✅ | `sessionStorage` is in memory. `localStorage` is `undefined` (with Node's warning) unless `--localstorage-file` is given; its data is saved as JSON in the VFS (Node uses SQLite). |
| `ErrorEvent`, `CloseEvent`, `QuotaExceededError` | ✅ | |
| `performance` | 🟡 | The browser's, extended with Node's `timerify`/`eventLoopUtilization`/`nodeTiming`. |
| `require`, `module`, `exports`, `__filename`, `__dirname`, `import.meta.{url,filename,dirname,resolve}` | ✅ | |
| `import.meta.main` | ✅ | `true` in the process' entry ES module (Node 24.2). |
| Worker-only globals (`self`, `postMessage`, `importScripts`, …) | ✅ | Hidden from programs, as in Node. |

## JavaScript built-ins

Node 26 ships V8 14.6. In OWC the language comes from the **browser's engine**. Where a feature is
small and can be emulated faithfully, OWC installs a polyfill if the engine lacks it
(`src/runtime/polyfills.js`), so it works in any modern browser. Each polyfill's output was compared
against Node 26's native implementation.

| Feature | Status |
|---|---|
| `using` / `await using` declarations | 🌐 Syntax needs engine support (Chromium 134+). `Symbol.dispose`/`asyncDispose` are polyfilled. |
| `DisposableStack`, `AsyncDisposableStack`, `SuppressedError` | ✅ Polyfilled. |
| `Promise.try`, `Error.isError`, `RegExp.escape`, `Math.f16round`, `Atomics.pause` | ✅ Polyfilled. |
| `Uint8Array.fromBase64`/`fromHex`, `toBase64`/`toHex`, `setFromBase64`/`setFromHex` | ✅ Polyfilled. |
| `Iterator.concat`, `Map`/`WeakMap#getOrInsert`/`getOrInsertComputed` | ✅ Polyfilled. |
| Iterator helpers, `Set` methods, `Array.fromAsync`, `Promise.withResolvers`, `Object.groupBy` | 🌐 (`Promise.withResolvers` is polyfilled). |
| `Temporal`, `Float16Array`, `Intl.DurationFormat` | 🌐 Not polyfilled. |
| `Error.captureStackTrace`, `Error.prepareStackTrace`, `Error.stackTraceLimit` | 🌐 V8-style stack APIs work in Chromium; other engines differ. |

## CLI flags (`node …`)

| Flag | Status |
|---|---|
| `-e`/`--eval`, `-p`/`--print`, `-r`/`--require`, `--import`, `--input-type` (including `*-typescript`), `-c`/`--check`, `-i`, `-v`, `-h` | ✅ |
| `--env-file`, `--env-file-if-exists`, `NODE_OPTIONS` | ✅ |
| `--experimental-strip-types`, `--no-experimental-strip-types`, `--experimental-transform-types` | ✅ (see TypeScript) |
| `--localstorage-file` | ✅ |
| `--no-warnings`, `--title` | ✅ |
| `--test` | 🟡 Runs the given test files or globs, or by default the files matching Node's patterns (`**/*.test.js`, `**/test/**/*.js`, …, TypeScript included), with one spec report. All files run in one process, as with `--test-isolation=none`, not one subprocess each. `--test-reporter` and the other `--test-*` options are ignored. |
| `-C`/`--conditions`, `--watch`, `--inspect*`, `--permission`, `--run`, `--experimental-loader` | ❌ (accepted or ignored, no effect) |
