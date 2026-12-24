# @openwebcontainer/java

Java 25 for [OpenWebContainer](https://github.com/jamiephan/openwebcontainer): OpenJDK's `javac`, and a
`java` command that compiles programs to WebAssembly with [TeaVM](https://teavm.org). Both run in the
browser, on the container's files.

```sh
npm install @openwebcontainer/nodejs @openwebcontainer/java
```

```js
import { WebContainer } from '@openwebcontainer/nodejs';
import { java } from '@openwebcontainer/java';

const container = await WebContainer.boot({ languages: [java()] });
await container.spawn('java', ['Main.java']);
```

Nothing is downloaded until `java` or `javac` runs. The first compilation fetches about 5 MB
(compressed). If your bundler does not copy the files in `dist/`, serve them yourself and pass their
URLs to `java({ launcherUrl, compilerUrl, compileClasslibUrl, runtimeClasslibUrl, deobfuscatorUrl })`.

The browser needs WebAssembly GC and `exnref`: Chrome 137, Firefox 131, Safari 18.4 or later.

## What works

- `java Main.java args`, including other source files it uses and compact source files
  (`void main() { IO.println("hi"); }`), `java -cp dir:lib.jar app.Main`, `java -jar app.jar`,
  `-D`, `-ea`, `@argfiles`, `java -version`.
- `javac` with `-d`, `-cp`, `-sourcepath` and javac's own error messages. It writes normal class files.
- Standard streams and pipes, `System.exit()`, uncaught exceptions with stack traces and exit code 1,
  Ctrl+C.
- `java.io` and `java.nio.file` on the container's files, `getResourceAsStream()` for files in
  directories and jars on the class path.
- Threads, virtual threads, `synchronized`, executors, `CompletableFuture`, locks.
- `HttpServer` (`com.sun.net.httpserver`), `ServerSocket` and `Socket` inside the container, with previews.
  `HttpClient` and `URL.openStream()` reach servers in the container and on the web.
- `ProcessBuilder` runs commands in the container.

`java` has no bytecode interpreter. It compiles the whole program before it starts, which takes
about two seconds, and keeps the result in `~/.cache/openwebcontainer-java`. Running unchanged code
again takes a fraction of a second.

## Class library

Programs use TeaVM's class library, not the JDK's. It has the commonly used parts of these packages:

- `java.lang`, `java.lang.annotation`, `java.lang.ref`, `java.lang.reflect` (little), `java.math`
- `java.io`, `java.nio`, `java.nio.charset`, `java.nio.file`
- `java.net` (`URL`, `URI`, sockets), `java.net.http`, `com.sun.net.httpserver`
- `java.text`, `java.time`
- `java.util`, `java.util.concurrent` (also `atomic`, `locks`), `java.util.function`, `java.util.jar`,
  `java.util.logging`, `java.util.regex`, `java.util.stream`, `java.util.zip`
- `java.security`: `MessageDigest` and little else

A class or method that is missing is a compile error (`cannot find symbol`), in `java` and `javac`
alike. A library that uses one throws `NoClassDefFoundError` or `NoSuchMethodError` when it gets
there, or is rejected if the compiler can't work around it. There is no `java.sql`, `java.beans`,
`javax.*`, AWT, Swing or JavaFX.

### Libraries

Put jars on the class path: `java -cp "lib/*" Main.java`. Small libraries without much reflection
work. Tried with simple programs:

| Works | Does not work |
| --- | --- |
| commonmark-java 0.33, JMustache 1.17, j2html 1.6, jsoup 1.24, minimal-json 0.9, org.json 20261213 | Spring 6.2 and 7.1, Spring Boot 4.2, FreeMarker 2.3, Jackson databind 2.23, picocli 4.7 |

Gson 2.15 parses JSON to a tree, but can't convert objects.

## Limits

- `javac` always writes Java 25 class files: `--release`, `-source` and `-target` are ignored.
- No Maven or Gradle, `jar`, `jshell` or `javadoc`, annotation processors, JNI or debugger.
- Code can't be loaded while a program runs: no `URLClassLoader`, agents or generated proxies.
  Reflection finds classes that are named in the code but does not list their members.
- `null`, array index, cast and division errors have no message, and `StackOverflowError` ends the
  program even in a `try` block.
- Threads take turns on one core and switch only when one waits, so a busy loop stops the others. A
  thread that reads `System.in` can stop the others until there is input.
- Sockets reach only the container. Requests to the web wait for the whole response, stop all
  threads meanwhile, and go through the browser, so hosts without CORS need the OpenWebContainer proxy.
- `HttpServer` has no HTTPS. `HttpClient` has no WebSockets, and holds bodies in memory.
- `Process` starts when its output or exit code is first needed and runs to its end.
- `String.format()` has no `%e`, `%g`, `%a` or `%t`.

## Licences

This package's own code is MIT. `dist/` also contains, with their licence texts in `dist/licenses/`:

- [TeaVM](https://github.com/konsoletyper/teavm) and its class library (Apache-2.0), with code of
  Apache Harmony (Apache-2.0), ThreeTen backport, JZlib and ASM (BSD-3-Clause) and Rhino (MPL-2.0)
- `javac` from [OpenJDK 25](https://github.com/openjdk/jdk25u) (GPL-2.0 with the Classpath Exception)

`compiler.wasm` is a modified copy of TeaVM's own build (December 2026): the TeaVM part of it has seven small
binary changes, listed and explained in `scripts/compiler-fixes.mjs` in the repository. Most correct code
that TeaVM 0.17.0 generates for methods that wait; the others improve how missing classes are reported. `javac` itself is unchanged.

`vendor/README.md` in the repository lists the sources and exact versions.
