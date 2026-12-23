// The `javac` command.
import fs from 'node:fs';
import path from 'node:path';
import { Compiler, collectSources, isFile, readClassPath, sourceRoot } from './compiler.js';
import { formatDiagnostics } from './diagnostics.js';
import { expandArgFiles, optionValue, usageError } from './options.js';
import { JAVA_VERSION } from './version.js';

const HELP = `Usage: javac <options> <source files>
where possible options include:
  -d <directory>                    Specify where to place generated class files
  -cp, -classpath, --class-path <path>
                                    Specify where to find user class files
  -sourcepath, --source-path <path> Specify where to find input source files
  -nowarn                           Generate no warnings
  -verbose                          Output messages about what the compiler is doing
  -version, --version               Version information
  -help, --help                     Print this help message
  @<filename>                       Read options and filenames from file
`;

/** Accepted and without effect: there is one language level, and classes always have debug information. */
const IGNORED = /^(-g(:.*)?|-Xlint.*|-Xdoclint.*|-X(diags|pkginfo|maxerrs|maxwarns).*|-parameters|-deprecation|-proc:.*|-implicit:.*|-J.*|--enable-preview)$/;
const IGNORED_WITH_VALUE = new Set(['-encoding', '-source', '--source', '-target', '--target', '--release', '-s', '-h']);

const help = () => {
  process.stdout.write(HELP);
  return 0;
};

export async function javac(argv) {
  const args = expandArgFiles(argv, fs);
  const files = [];
  let outDir = null;
  let classPath = process.env.CLASSPATH || '.';
  let sourcePath = null;
  let verbose = false;
  let nowarn = false;
  let werror = false;
  while (args.length) {
    const a = args.shift();
    const name = a.startsWith('--') ? a.split('=')[0] : a;
    if (name === '-d') outDir = optionValue(a, args);
    else if (name === '-cp' || name === '-classpath' || name === '--class-path') classPath = optionValue(a, args);
    else if (name === '-sourcepath' || name === '--source-path') sourcePath = optionValue(a, args);
    else if (name === '-verbose') verbose = true;
    else if (name === '-nowarn') nowarn = true;
    else if (name === '-Werror') werror = true;
    else if (name === '-version' || name === '--version') {
      process.stdout.write(`javac ${JAVA_VERSION}\n`);
      return 0;
    }
    else if (name === '-help' || name === '--help' || name === '-?') return help();
    else if (IGNORED.test(a)) continue;
    else if (IGNORED_WITH_VALUE.has(name)) optionValue(a, args);
    else if (a[0] === '-') throw usageError(`error: invalid flag: ${a}\nUsage: javac <options> <source files>\nuse --help for a list of possible options`);
    else files.push(a);
  }
  if (!argv.length) return help();
  if (!files.length) throw usageError('error: no source files');
  for (const f of files) {
    if (!f.endsWith('.java')) throw usageError(`error: Class names, '${f}', are only accepted if annotation processing is explicitly requested`);
    if (!isFile(f)) throw usageError(`error: file not found: ${f}\nUsage: javac <options> <source files>\nuse --help for a list of possible options`);
  }

  const entries = classPath.split(':');
  const roots = (sourcePath ?? classPath).split(':').map((p) => p || '.').filter((p) => !/\.jar$/i.test(p));
  if (sourcePath === null) for (const f of files) roots.push(sourceRoot(f, fs.readFileSync(f, 'utf8')));
  const sources = collectSources(files, [...new Set(roots)]);
  const compiler = await Compiler.load();
  compiler.addClassPath(readClassPath(entries));
  const { ok, classes, diagnostics } = compiler.javac(sources);
  process.stderr.write(formatDiagnostics(nowarn ? diagnostics.filter((d) => d.severity === 'error') : diagnostics, sources));
  if (!ok) return 1;
  if (werror && diagnostics.some((d) => d.severity !== 'error')) {
    console.error('error: warnings found and -Werror specified');
    return 1;
  }

  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  for (const [name, data] of classes) {
    // Without -d a class goes next to its source.
    const file = outDir ? path.join(outDir, name) : path.join(sourceDir(name, sources), path.basename(name));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    if (verbose) console.error(`[wrote ${file}]`);
  }
  return 0;
}

/** Directory of the source that declares a class. */
function sourceDir(className, sources) {
  const top = className.replace(/\.class$/, '').replace(/\$.*$/, '');
  const byName = [...sources.keys()].find((f) => path.resolve(f).endsWith(`/${top}.java`));
  if (byName) return path.dirname(byName);
  const simple = path.basename(top);
  const declares = new RegExp(`\\b(class|interface|enum|record)\\s+${simple.replaceAll('$', '\\$')}\\b`);
  return path.dirname([...sources].find(([, text]) => declares.test(text))?.[0] ?? '.');
}
