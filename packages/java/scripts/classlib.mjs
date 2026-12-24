// Extends TeaVM's class library with the Java sources in src/classlib, using the same compiler that
// runs in the browser (it also runs in Node), so building needs no JDK.
//
//   src/classlib/jdk/    classes TeaVM lacks: java.net.Socket, com.sun.net.httpserver, …
//   src/classlib/teavm/  replacements for TeaVM's own classes
//   src/classlib/owc/    the bridge to the container
//
// TeaVM keeps two archives: what javac sees (`java/util/Map.class`, signatures only) and what is
// compiled into programs (`org/teavm/classlib/java/util/TMap.class`, renamed as it is read).
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readArchive, writeArchive } from '../src/archive.js';
import { addStaticMethods, mapStrings, moduleInfo, parseClass } from '../src/classfile.js';

/**
 * Classes of java.* packages can't be compiled under their own names: those packages belong to the
 * module java.base. They are compiled with this prefix, which is then removed from the class files.
 */
const PREFIX = 'owcjdk';
const isJdk = (name) => /^(java|com)\//.test(name);

const int8 = (b) => new Int8Array(b.buffer, b.byteOffset, b.byteLength);
const bytes = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice();

function sources(dir) {
  return readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith('.java'))
    .map((f) => ({ path: f.split(path.sep).join('/'), text: readFileSync(path.join(dir, f), 'utf8') }));
}

/** Put a source of a JDK class in its prefixed package, without changing line numbers. */
function prefixPackage({ path: file, text }, sdkPackages) {
  const pkg = path.posix.dirname(file).replaceAll('/', '.');
  const siblings = sdkPackages.has(pkg.replaceAll('.', '/')) ? ` import ${pkg}.*;` : '';
  return { path: `${PREFIX}/${file}`, text: text.replace(/^package [\w.]+;/m, `package ${PREFIX}.${pkg};${siblings}`) };
}

export async function buildClasslib({ vendor, src }) {
  const { load } = await import(pathToFileURL(path.join(vendor, 'compiler.wasm-runtime.js')));
  const archive = (name) => gunzipSync(readFileSync(path.join(vendor, name)));
  const sdk = readArchive(archive('compile-classlib-teavm.bin'));
  const runtime = readArchive(archive('runtime-classlib-teavm.bin'));
  // Named by a constructor of FileInputStream, so javac needs it. Its package is not exported.
  const internal = 'org/teavm/runtime/fs/VirtualFileAccessor.class';
  sdk.set(internal, runtime.get(internal));
  const packages = new Set([...sdk.keys()].filter((n) => n.includes('/')).map((n) => path.posix.dirname(n)));

  const { exports } = await load(readFileSync(path.join(vendor, 'compiler.wasm')), { noAutoImports: true });
  const compiler = exports.createCompiler();
  let errors = [];
  compiler.onDiagnostic((d) => d.severity === 'error' && errors.push(`${d.fileName}:${d.lineNumber}: ${d.message}`));
  for (const [name, data] of runtime) if (name.endsWith('.class') && (!sdk.has(name) || name === internal)) compiler.addClassFile(name, int8(data));
  /** Compile sources against the current state of `sdk`. */
  const compile = (files) => {
    errors = [];
    compiler.setSdk(int8(gzipSync(writeArchive(sdk))));
    compiler.clearSourceFiles();
    compiler.clearOutputFiles();
    for (const { path: file, text } of files) compiler.addSourceFile(file, text);
    if (!compiler.compile()) throw new Error(`class library: ${errors.length} errors\n${errors.join('\n')}`);
    return compiler.listOutputFiles().map((file) => [file, bytes(compiler.getOutputFile(file))]);
  };

  // First TeaVM's classes, then the ones that use their additions.
  // (java.time is ThreeTen backport, in its own package.)
  const visible = (s) => s.replace(/org\/teavm\/classlib\/(java\/(?:\w+\/)*)T(?=[A-Z])/g, '$1').replace(/org\/threeten\/bp\//g, 'java/time/');
  const bridge = sources(path.join(src, 'classlib/owc')).map((s) => ({ ...s, path: `owc/${s.path}` }));
  for (const [file, data] of compile([...sources(path.join(src, 'classlib/teavm')), ...bridge])) {
    runtime.set(file, data);
    compiler.addClassFile(file, int8(data));
    if (file.startsWith('owc/')) sdk.set(file, data);
    else if (visible(file) !== file && !/\/TSystem\b/.test(file)) sdk.set(visible(file), mapStrings(data, visible));
  }
  // In System the streams are fields for javac and methods for TeaVM, so only declare what is new.
  sdk.set('java/lang/System.class', addStaticMethods(sdk.get('java/lang/System.class'), [
    { name: 'setIn', desc: '(Ljava/io/InputStream;)V' },
    { name: 'getenv', desc: '()Ljava/util/Map;', signature: '()Ljava/util/Map<Ljava/lang/String;Ljava/lang/String;>;' },
  ]));

  const jdk = sources(path.join(src, 'classlib/jdk'));
  const own = jdk.map((s) => s.path.replace(/\.java$/, '').replaceAll('/', '\\.'));
  const ownNames = new RegExp(`(?<![\\w.])(?:${own.join('|')})(?!\\w)`, 'g');
  const unprefixed = (s) => s.replaceAll(`${PREFIX}/`, '').replaceAll(`${PREFIX}.`, '');
  const prefixed = jdk.map((s) => prefixPackage(s, packages)).map((s) => ({ ...s, text: s.text.replace(ownNames, (n) => `${PREFIX}.${n}`) }));
  for (const [file, compiled] of compile(prefixed)) {
    const name = unprefixed(file);
    const data = mapStrings(compiled, unprefixed);
    runtime.set(name.replace(/^java\/(.*\/)?([^/]+)$/, 'org/teavm/classlib/java/$1T$2'), data);
    sdk.set(name, data);
  }
  const exported = new Set([...sdk.keys()].filter((n) => n.includes('/')).map((n) => path.posix.dirname(n)));
  exported.delete(path.posix.dirname(internal));
  sdk.set('module-info.class', moduleInfo('java.base', [...exported], parseClass(sdk.get('java/lang/Object.class')).major));

  const pack = (files) => gzipSync(writeArchive(files), { level: 9 });
  return { sdk: pack(sdk), runtime: pack(runtime), classes: [...sdk.keys()].filter(isJdk) };
}
