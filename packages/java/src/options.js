/** An error in how a command was used: printed without a stack. */
export const usageError = (message) => Object.assign(new Error(message), { usage: true });

/** Replace `@file` arguments by the arguments in that file. */
export function expandArgFiles(args, fs) {
  return args.flatMap((a) => {
    if (a[0] !== '@' || a.length === 1) return [a];
    if (a[1] === '@') return [a.slice(1)];
    let text;
    try {
      text = fs.readFileSync(a.slice(1), 'utf8');
    } catch {
      throw usageError(`error: could not open \`${a.slice(1)}'`);
    }
    return [...text.replace(/^\s*#.*$/gm, '').matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)].map((m) => m[1]?.replace(/\\(.)/g, '$1') ?? m[2] ?? m[3]);
  });
}

/** The value of an option: `--name=value`, or the next argument. */
export function optionValue(arg, rest) {
  const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
  if (eq > 0) return arg.slice(eq + 1);
  if (!rest.length) throw usageError(`error: ${arg} requires an argument`);
  return rest.shift();
}
