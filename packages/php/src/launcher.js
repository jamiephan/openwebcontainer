// The `php` and `composer` commands.
import { cli } from './cli.js';
import { serve } from './server.js';
import { writeOut } from './runtime.js';
import { prefetch } from './prefetch.js';

const host = require('owc:host');
const path = require('path');
const fs = require('fs');

// CLI options that take a value (in the next argument, or attached).
const TAKES_VALUE = new Set(['-c', '-d', '-f', '-r', '-B', '-R', '-F', '-E', '-S', '-t', '-z', '--rf', '--rc', '--re', '--rz', '--ri']);

/** The options before the script name, as `{ name: value }`. */
function options(args) {
  const found = {};
  for (let i = 0; i < args.length && args[i].startsWith('-') && args[i] !== '--' && args[i] !== '-'; i++) {
    const name = args[i].startsWith('--') ? args[i] : args[i].slice(0, 2);
    const attached = args[i].length > name.length ? args[i].slice(name.length).replace(/^=/, '') : undefined;
    found[name] = TAKES_VALUE.has(name) ? attached ?? args[++i] : true;
    // -r, -f and -S end the options that matter here, except -S's -t and router.
    if (name === '-r' || name === '-f') break;
  }
  return found;
}

function serverArguments(args) {
  let address;
  let docroot;
  let router;
  const ini = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].slice(0, 2);
    const value = () => (args[i].length > 2 ? args[i].slice(2) : args[++i]);
    if (flag === '-S') address = value();
    else if (flag === '-t') docroot = value();
    else if (flag === '-d') {
      const setting = value() ?? '';
      ini.push(setting.includes('=') ? setting : `${setting}=1`);
    } else if (!args[i].startsWith('-')) router = args[i];
  }
  return { address, docroot, router, extraIni: ini.join('\n') };
}

async function main() {
  const args = process.argv.slice(2);
  if (path.basename(process.argv[1]) === 'composer') {
    process.env.COMPOSER_ALLOW_SUPERUSER ??= '1';
    // Zend's allocator trims mmap()ed regions to align its blocks, which Emscripten
    // cannot do, so large downloads run out of memory. Plain malloc() copes.
    process.env.USE_ZEND_ALLOC ??= '0';
    prefetch(args);
    process.exit(await cli(args, { composer: true }));
  }
  const found = options(args);
  if (found['-S'] !== undefined) return serve(serverArguments(args));
  // An explicit php.ini is added to the built-in one, which loads the extensions.
  const file = found['-c'];
  const extraIni = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rest = file === undefined ? args : args.filter((a, i) => !(a.startsWith('-c') || args[i - 1] === '-c'));
  process.exit(await cli(rest.filter((a) => a !== '-n'), { interactive: !!found['-a'], extraIni }));
}

host.track(
  main().catch((e) => {
    writeOut(2, Buffer.from(`php: ${e?.code === 'ERR_OWC_ASSET_UNAVAILABLE' ? e.message : e?.stack ?? e}\n`));
    process.exit(255);
  }),
);
