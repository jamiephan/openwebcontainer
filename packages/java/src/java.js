// The `java` command. There is no bytecode interpreter: a program is compiled to wasm the first
// time it runs, and the result kept in a cache keyed by everything it was made from.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MAIN_CLASS, Compiler, collectSources, isFile, launchedClass, readClassPath, readZip, sourceRoot } from './compiler.js';
import { mainKind, parseClass } from './classfile.js';
import { formatDiagnostics } from './diagnostics.js';
import { expandArgFiles, optionValue, usageError } from './options.js';
import { runProgram } from './runtime.js';
import { JAVA_VERSION, TEAVM_VERSION } from './version.js';

const VERSION = `java ${JAVA_VERSION} for OpenWebContainer (TeaVM ${TEAVM_VERSION})
Java compiler: OpenJDK javac ${JAVA_VERSION}. Programs are compiled to WebAssembly by TeaVM.
Class library: a subset of Java SE, see https://github.com/jamiephan/openwebcontainer/tree/main/packages/java#class-library
`;
const HELP = `Usage: java [options] <mainclass> [args...]
           (to execute a class)
   or  java [options] -jar <jarfile> [args...]
           (to execute a jar file)
   or  java [options] <sourcefile>.java [args...]
           (to execute a source-file program)

 where options include:
    -cp <class search path of directories and zip/jar files>
    -classpath, --class-path <class search path>
    -D<name>=<value>    set a system property
    -ea, -enableassertions
                        enable assertions
    -version, --version, -showversion
                        print product version
    -help, --help, -?   print this help message
    @argument files     one or more argument files containing options
`;

/** Options for a JVM, which this is not. */
const IGNORED = /^(-X.*|-server|-client|-da|-disableassertions|-esa|-dsa|--enable-preview|--enable-native-access.*|-verbose.*)$/;
const IGNORED_WITH_VALUE = new Set(['--source', '--add-opens', '--add-exports', '--add-modules', '--add-reads']);
const MAX_CACHED = 20;

export async function java(argv) {
  let args = [...argv];
  let classPath = null;
  let jar = null;
  let assertions = false;
  const defined = {};
  const print = (text, fd) => (fs.writeSync(fd, text), 0);
  let main = null;
  // Argument files apply to options, not to the arguments of the program.
  while (args.length) {
    if (args[0][0] === '@') args = [...expandArgFiles([args.shift()], fs), ...args];
    const a = args.shift();
    const name = a.startsWith('--') ? a.split('=')[0] : a;
    if (name === '-cp' || name === '-classpath' || name === '--class-path') classPath = optionValue(a, args);
    else if (name === '-jar') {
      jar = optionValue(a, args);
      break;
    } else if (a.startsWith('-D')) {
      const eq = a.indexOf('=');
      defined[a.slice(2, eq < 0 ? undefined : eq)] = eq < 0 ? '' : a.slice(eq + 1);
    } else if (name === '-ea' || a.startsWith('-ea:') || a.startsWith('-enableassertions')) assertions = true;
    else if (name === '-version') return print(VERSION, 2);
    else if (name === '--version') return print(VERSION, 1);
    else if (name === '-showversion') print(VERSION, 2);
    else if (name === '-help' || name === '-?') return print(HELP, 2);
    else if (name === '--help') return print(HELP, 1);
    else if (IGNORED.test(a)) continue;
    else if (IGNORED_WITH_VALUE.has(name)) optionValue(a, args);
    else if (a[0] === '-') throw usageError(`Unrecognized option: ${a}\nError: Could not create the Java Virtual Machine.`);
    else {
      main = a;
      break;
    }
  }
  if (!main && !jar) return print(HELP, 2) || 1;

  let program;
  if (jar) {
    if (!isFile(jar)) throw usageError(`Error: Unable to access jarfile ${jar}`);
    const manifest = readZip(fs.readFileSync(jar), (n) => n === 'META-INF/MANIFEST.MF').get('META-INF/MANIFEST.MF')?.toString().replace(/\r?\n /g, '') ?? '';
    const attribute = (n) => new RegExp(`^${n}:\\s*(.*?)\\s*$`, 'im').exec(manifest)?.[1];
    main = attribute('Main-Class');
    if (!main) throw usageError(`no main manifest attribute, in ${jar}`);
    const extra = (attribute('Class-Path') ?? '').split(/\s+/).filter(Boolean).map((p) => path.join(path.dirname(jar), p));
    classPath = [jar, ...extra].join(':');
    program = await fromClasses(main, classPath, { assertions });
  } else if (main.endsWith('.java')) {
    if (!isFile(main)) throw usageError(`error: file not found: ${main}`);
    program = await fromSource(main, classPath ?? process.env.CLASSPATH ?? '', { assertions });
  } else {
    classPath ??= process.env.CLASSPATH || '.';
    program = await fromClasses(main.replaceAll('/', '.'), classPath, { assertions });
  }
  if (!program) return 1;

  const properties = {
    'java.version': JAVA_VERSION,
    'java.specification.version': JAVA_VERSION,
    'java.vendor': 'OpenWebContainer',
    'java.vm.name': 'TeaVM',
    'java.home': '/usr/local/lib/java',
    'java.class.path': classPath ?? '',
    'os.name': 'Linux',
    'os.arch': 'wasm',
    'os.version': os.release(),
    'user.name': os.userInfo().username,
    'user.home': os.homedir(),
    'user.dir': process.cwd(),
    'file.encoding': 'UTF-8',
    'native.encoding': 'UTF-8',
    'stdout.encoding': 'UTF-8',
    ...defined,
    'owc.defined': Object.keys(defined).join('\0'),
  };
  // Never returns: the program ends the process.
  await runProgram(program, args, properties);
}

/** `java File.java`: compile in memory and run the first class. */
async function fromSource(file, classPath, options) {
  const text = fs.readFileSync(file, 'utf8');
  const entries = classPath ? classPath.split(':') : [];
  const sources = collectSources([file], [sourceRoot(file, text)]);
  const libraries = readClassPath(entries);
  const key = cacheKey('source', options, [...sources].flat(), libraries);
  return cached(key, async () => {
    const compiler = await Compiler.load();
    compiler.addClassPath(libraries);
    const { ok, classes, diagnostics } = compiler.javac(sources, { relaxed: true });
    process.stderr.write(formatDiagnostics(diagnostics, sources));
    if (!ok) {
      console.error('error: compilation failed');
      return null;
    }
    const main = launchedClass(file, text, classes);
    return link(compiler, main, classes.get(`${main.replaceAll('.', '/')}.class`), options, `error: no main method found in ${main}`);
  });
}

/** `java Main`: run compiled classes. */
async function fromClasses(main, classPath, options) {
  const classes = readClassPath(classPath.split(':'));
  const bytes = classes.get(`${main.replaceAll('.', '/')}.class`);
  if (!bytes) {
    console.error(`Error: Could not find or load main class ${main}\nCaused by: java.lang.ClassNotFoundException: ${main}`);
    return null;
  }
  const used = reachable(main.replaceAll('.', '/'), classes);
  return cached(cacheKey(main, options, [], used), async () => {
    const compiler = await Compiler.load();
    compiler.addClassPath(classes);
    return link(
      compiler, main, bytes, options,
      `Error: Main method not found in class ${main}, please define the main method as:\n   public static void main(String[] args)`,
    );
  });
}

async function link(compiler, main, bytes, options, noMain) {
  if (!bytes || !mainKind(parseClass(bytes))) {
    console.error(noMain);
    return null;
  }
  const { wasm, errors } = await compiler.link(main, bytes, options);
  if (wasm) return wasm;
  // Typically a class or method that TeaVM's class library does not have.
  for (const e of new Set(errors)) console.error(`error: ${e.replaceAll(MAIN_CLASS, main)}`);
  console.error(`error: ${main} can't be compiled to WebAssembly (see "Class library" in the README of @openwebcontainer/java)`);
  return null;
}

/** The classes a class uses, directly or not, so that unrelated files don't invalidate the cache. */
function reachable(name, classes) {
  const used = new Map();
  const queue = [name];
  while (queue.length) {
    const file = `${queue.pop()}.class`;
    if (used.has(file) || !classes.has(file)) continue;
    used.set(file, classes.get(file));
    queue.push(...parseClass(classes.get(file)).refs.map((r) => r.replace(/^\[+L(.*);$/, '$1')));
  }
  return used;
}

function cacheKey(kind, options, texts, classes) {
  const h = createHash('sha256');
  h.update(JSON.stringify([BUILD_ID, kind, options, texts]));
  for (const [name, data] of [...classes].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(`${name}\0${data.length}\0`).update(data);
  return h.digest('hex');
}

async function cached(key, make) {
  const dir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'openwebcontainer-java');
  const file = path.join(dir, `${key}.wasm`);
  if (isFile(file)) return fs.readFileSync(file);
  const wasm = await make();
  if (!wasm) return null;
  // Running works without a cache, for instance on a read-only home.
  try {
    fs.mkdirSync(dir, { recursive: true });
    const old = fs.readdirSync(dir).map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of old.slice(MAX_CACHED - 1)) fs.rmSync(f, { force: true });
    fs.writeFileSync(file, wasm);
  } catch {}
  return wasm;
}
