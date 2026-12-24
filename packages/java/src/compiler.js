// The compiler: OpenJDK's javac and TeaVM in one wasm module (see vendor/README.md).
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { loadAsset } from 'owc:host';
import { load } from '../vendor/compiler.wasm-runtime.js';
import { mainKind, parseClass } from './classfile.js';

/** Name of the generated class that calls the program's main method. */
export const MAIN_CLASS = 'OwcMain$';
const SKIP = new Set(['node_modules', '.git']);

const int8 = (b) => new Int8Array(b.buffer, b.byteOffset, b.byteLength);
const uint8 = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice();
const isDirectory = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
export const isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

// ------------------------------------------------------------------ class path

/** Every class on a class path of directories and jars: `java/util/Map.class` → bytes. The first of a name wins. */
export function readClassPath(entries) {
  const classes = new Map();
  const walk = (root, rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(root, name);
      } else if (e.name.endsWith('.class') && !classes.has(name)) {
        classes.set(name, fs.readFileSync(path.join(root, name)));
      }
    }
  };
  for (const entry of entries.flatMap(expandWildcard)) {
    if (/\.(jar|zip)$/i.test(entry)) {
      if (!isFile(entry)) continue;
      const isClass = (n) => n.endsWith('.class') && !/(^|\/)module-info\.class$|^META-INF\//.test(n);
      for (const [name, data] of readZip(fs.readFileSync(entry), isClass)) if (!classes.has(name)) classes.set(name, data);
    } else if (isDirectory(entry)) {
      walk(entry, '');
    }
  }
  return classes;
}

/** A function that finds files by name on a class path, for getResourceAsStream(). */
export function resourceFinder(classPath) {
  const jars = new Map();
  const entries = classPath.split(':').flatMap(expandWildcard);
  return (name) => {
    for (const entry of entries) {
      if (!/\.(jar|zip)$/i.test(entry)) {
        if (isFile(path.join(entry, name))) return fs.readFileSync(path.join(entry, name));
      } else if (isFile(entry)) {
        if (!jars.has(entry)) jars.set(entry, fs.readFileSync(entry));
        const data = readZip(jars.get(entry), (n) => n === name).get(name);
        if (data) return data;
      }
    }
    return null;
  };
}

/** `lib/*` on a class path means every jar in lib. */
function expandWildcard(entry) {
  if (entry !== '*' && !entry.endsWith('/*')) return [entry || '.'];
  const dir = entry.slice(0, -1) || '.';
  return isDirectory(dir) ? fs.readdirSync(dir).filter((f) => /\.jar$/i.test(f)).map((f) => path.join(dir, f)) : [];
}

// ------------------------------------------------------------------ sources

/** Source text without comments and literals, for looking up names in it. */
const bare = (text) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, ' ');

/**
 * Hexadecimal floating-point literals (`0x1.8p3`) as decimal ones. This build of javac can't parse
 * them and silently makes them NaN.
 */
export function decimalLiterals(text) {
  if (!/0x[\da-f_.]*p/i.test(text)) return text;
  const token = /\/\*[\s\S]*?\*\/|\/\/.*|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?<![\w.])0x([\da-f_]*)\.?([\da-f_]*)p([+-]?[\d_]+)([fd]?)/gi;
  return text.replace(token, (all, whole, fraction, exponent, suffix) => {
    if (exponent === undefined) return all;
    const digits = fraction.replaceAll('_', '');
    const mantissa = parseInt(whole.replaceAll('_', '') + digits, 16);
    return `${mantissa * 2 ** (exponent.replaceAll('_', '') - 4 * digits.length)}${suffix || 'd'}`;
  });
}

const packageOf = (code) => /^\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*package\s+([\w.]+)\s*;/.exec(code)?.[1] ?? '';

/**
 * Like javac's implicit source path: add the sources of classes that `files` use, looked up in
 * `roots` by package and name. Returns path → text, starting with `files`.
 */
export function collectSources(files, roots) {
  const sources = new Map();
  const seen = new Set();
  const queue = [...files];
  const enqueue = (rel) => {
    for (const root of roots) {
      const file = path.join(root, rel);
      if (seen.has(path.resolve(file)) || !isFile(file)) continue;
      queue.push(file);
      return;
    }
  };
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(path.resolve(file))) continue;
    seen.add(path.resolve(file));
    const text = fs.readFileSync(file, 'utf8');
    sources.set(file, text);
    const code = bare(text);
    const names = new Set(code.match(/\b[A-Z]\w*/g));
    const packages = new Set([packageOf(code).replaceAll('.', '/')]);
    for (const [, name] of code.matchAll(/(?<![\w.])((?:[a-z_]\w*\s*\.\s*)+)(?=[A-Z*])/g)) packages.add(name.replace(/\s/g, '').slice(0, -1).replaceAll('.', '/'));
    for (const p of packages) {
      // Only packages that exist here: this skips java.util and the like.
      if (p && !roots.some((r) => isDirectory(path.join(r, p)))) continue;
      for (const n of names) enqueue(p ? `${p}/${n}.java` : `${n}.java`);
    }
  }
  return sources;
}

/** Root of a source tree: the file's directory without its package. */
export function sourceRoot(file, text) {
  const dir = path.dirname(file);
  const pkg = packageOf(bare(text)).replaceAll('.', '/');
  const abs = path.resolve(dir);
  if (!pkg) return dir;
  return abs === `/${pkg}` || abs.endsWith(`/${pkg}`) ? path.relative('', abs.slice(0, -pkg.length)) || '.' : dir;
}

/** Types declared at the top level of a source, in order: `{ name, public }`. */
export function topLevelTypes(text) {
  const types = [];
  let depth = 0;
  for (const m of bare(text).matchAll(/[{}()]|(\bpublic\s+(?:(?:abstract|final|sealed|non-sealed|strictfp)\s+)*)?(?<![\w.])(?:class|interface|enum|record)\s+(\w+)/g)) {
    if (m[0] === '{' || m[0] === '(') depth++;
    else if (m[0] === '}' || m[0] === ')') depth--;
    else if (depth === 0) types.push({ name: m[2], public: !!m[1] });
  }
  return types;
}

/** The class `java File.java` runs: the first in the file, or the implicit one of a compact source file. */
export function launchedClass(file, text, classes) {
  const pkg = packageOf(bare(text));
  const name = path.basename(file, '.java');
  const types = topLevelTypes(text).map((t) => t.name);
  const implicit = classes.has(`${name}.class`) && !types.includes(name);
  return (pkg ? `${pkg}.` : '') + (implicit || !types.length ? name : types[0]);
}

/** Entries of a zip or jar file whose name passes `filter`: name → bytes. */
export function readZip(b, filter = () => true) {
  const files = new Map();
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a jar file');
  let p = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    const [method, size, nameLength, extraLength, commentLength, at] = [
      b.readUInt16LE(p + 10), b.readUInt32LE(p + 20), b.readUInt16LE(p + 28), b.readUInt16LE(p + 30), b.readUInt16LE(p + 32), b.readUInt32LE(p + 42),
    ];
    const name = b.toString('utf8', p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;
    if (!filter(name)) continue;
    const start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
    const data = b.subarray(start, start + size);
    files.set(name, method ? inflateRawSync(data) : data);
  }
  return files;
}

// ------------------------------------------------------------------ compiler

/** `file:line: ` of a TeaVM diagnostic. Its getters throw when it has no location. */
function location(d) {
  try {
    return d.fileName ? `${d.fileName}:${d.lineNumber}: ` : '';
  } catch {
    return '';
  }
}

export class Compiler {
  static async load() {
    const { exports } = await load(int8(loadAsset('java/compiler.wasm')), { noAutoImports: true });
    return new Compiler(exports.createCompiler());
  }

  constructor(compiler) {
    this._c = compiler;
    this._listener = () => {};
    compiler.onDiagnostic((d) => this._listener(d));
    compiler.setSdk(int8(loadAsset('java/compile-classlib.bin')));
  }

  addClassPath(classes) {
    for (const [name, data] of classes) this._c.addClassFile(name, int8(data));
  }

  /**
   * Compile sources (path → text). Returns `{ ok, classes: Map(name → bytes), diagnostics }`.
   * With `relaxed`, a public class may have another name than its file, as `java File.java` allows.
   */
  javac(sources, { relaxed = false } = {}) {
    const diagnostics = [];
    const names = new Map();
    this._c.clearSourceFiles();
    for (const [file, text] of sources) {
      const type = relaxed && topLevelTypes(text).find((t) => t.public)?.name;
      const name = type ? path.join(path.dirname(file), `${type}.java`) : file;
      names.set(name, file);
      this._c.addSourceFile(name, decimalLiterals(text));
    }
    this._listener = (d) => {
      const { type, severity, lineNumber, columnNumber, message } = d;
      if (type === 'javac') diagnostics.push({ severity, file: names.get(d.fileName) ?? d.fileName, line: lineNumber, column: columnNumber, message });
    };
    const before = new Set(this._c.listOutputFiles());
    const ok = this._c.compile();
    const classes = new Map();
    for (const f of this._c.listOutputFiles()) {
      if (before.has(f)) continue;
      const data = this._c.getOutputFile(f);
      classes.set(f, uint8(data));
      // javac looks for classes among its input only.
      this._c.addClassFile(f, data);
    }
    return { ok, classes, diagnostics };
  }

  /** Compile a program to wasm, starting from `mainClass` (`pkg.Main`), whose class file is `mainBytes`. */
  async link(mainClass, mainBytes, { assertions = false } = {}) {
    const kind = mainKind(parseClass(mainBytes));
    const dot = mainClass.lastIndexOf('.');
    const pkg = dot < 0 ? '' : mainClass.slice(0, dot);
    const simple = mainClass.slice(dot + 1).replaceAll('$', '.');
    const target = kind.startsWith('static') ? simple : `new ${simple}()`;
    const call = `${target}.main(${kind.endsWith('args') ? 'args' : ''})`;
    const source = `${pkg && `package ${pkg};`} class ${MAIN_CLASS} { public static void main(String[] args) { owc.rt.Boot.run(() -> ${call}); } }`;
    const wrapper = `${pkg ? `${pkg.replaceAll('.', '/')}/` : ''}${MAIN_CLASS}.java`;
    const { ok, diagnostics } = this.javac(new Map([[wrapper, source]]));
    if (!ok) return { errors: diagnostics.map((d) => d.message) };
    this._c.setTeaVMClasslib(int8(loadAsset('java/runtime-classlib.bin')));
    const errors = [];
    this._listener = (d) => {
      if (d.type === 'teavm' && d.severity === 'error') errors.push(`${location(d)}${d.message}`);
    };
    const options = { outputName: 'app', mainClass: pkg ? `${pkg}.${MAIN_CLASS}` : MAIN_CLASS, assertionsRemoved: !assertions };
    let crash = null;
    const done = await this._c.generateWebAssembly(options).catch((e) => {
      crash = `the compiler failed: ${e?.message ?? 'internal error'}`;
    });
    // What is missing is an error when the program gets there, as on a JVM (see scripts/compiler-fixes.mjs).
    const isMissing = (e) => /(Class|Method|Field) \S+ was not found$/.test(e);
    const fatal = errors.filter((e) => !isMissing(e)).map((e) => e.split('\n')[0]);
    if (crash || fatal.length || (!done && !this._c.listWebAssemblyOutputFiles().includes('app.wasm'))) {
      // Failures inside the compiler are usually caused by what is missing.
      return { errors: [...errors.filter(isMissing).slice(0, 20), ...fatal, ...(crash ? [crash] : [])] };
    }
    return { wasm: uint8(this._c.getWebAssemblyOutputFile('app.wasm')) };
  }
}
