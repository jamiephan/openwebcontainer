// `php` (and `composer`): the CLI SAPI, run once.
import { createPhp, writeOut, COMPOSER, PRELUDE } from './runtime.js';

const fs = require('fs');

function readStdin(bytes) {
  for (;;) {
    try {
      return fs.readSync(0, bytes, 0, bytes.length, null);
    } catch (e) {
      if (e.code === 'EOF') return 0;
      if (e.code !== 'EAGAIN') throw e;
    }
  }
}

export async function cli(args, { composer = false, interactive = false, extraIni = '' } = {}) {
  const php = await createPhp('cli', { stdio: [readStdin, (b) => writeOut(1, b), (b) => writeOut(2, b)], extraIni, interactive });
  const argv = ['php', '-c', '/owc/php.ini', ...(composer ? [COMPOSER] : []), ...args];
  // auto_prepend_file does not apply to -r code.
  const code = composer ? -1 : argv.indexOf('-r', 3);
  if (code > 0 && code + 1 < argv.length) argv[code + 1] = `require '${PRELUDE}'; ${argv[code + 1]}`;

  const pointers = argv.map((arg) => {
    const size = php.lengthBytesUTF8(arg) + 1;
    const p = php._malloc(size);
    php.stringToUTF8(arg, p, size);
    return p;
  });
  const array = php._malloc(4 * (argv.length + 1));
  [...pointers, 0].forEach((p, i) => php.setValue(array + 4 * i, p, '*'));
  try {
    return await php.ccall('wasm_sapi_cli_main', 'number', ['number', 'number'], [argv.length, array], { async: true });
  } catch (e) {
    if (typeof e?.status === 'number') return e.status;
    writeOut(2, Buffer.from(`PHP Fatal error:  the runtime crashed: ${e?.message ?? e}\n`));
    return 255;
  }
}
