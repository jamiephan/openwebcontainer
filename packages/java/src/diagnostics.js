// Compiler messages in javac's own format:
//
//   Main.java:3: error: cannot find symbol
//           foo();
//           ^
//     symbol:   method foo()
//   1 error

const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

export function formatDiagnostics(diagnostics, sources) {
  const lines = [];
  let errors = 0;
  let warnings = 0;
  for (const { severity, file, line, column, message: full } of diagnostics) {
    // javac's own command line shortens JDK class names in messages in the same way.
    const message = full.replace(/(?<![\w.])java(?:\.[a-z]\w*)+\.(?=[A-Z])/g, '');
    if (severity === 'error') errors++;
    if (severity === 'warning') warnings++;
    const label = severity === 'error' ? 'error: ' : severity === 'warning' ? 'warning: ' : 'Note: ';
    const [first, ...details] = message.split('\n');
    lines.push(file && line > 0 ? `${file}:${line}: ${label}${first}` : `${label}${first}`);
    const text = line > 0 ? sources.get(file)?.split(/\r?\n/)[line - 1] : undefined;
    if (text !== undefined) {
      lines.push(text);
      if (column > 0) lines.push(`${text.slice(0, column - 1).replace(/[^\t]/g, ' ')}^`);
    }
    lines.push(...details);
  }
  if (errors) lines.push(plural(errors, 'error'));
  if (warnings) lines.push(plural(warnings, 'warning'));
  return lines.map((l) => `${l}\n`).join('');
}
