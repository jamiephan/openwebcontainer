// TypeScript without a build step: Node runs .ts files directly by stripping their types, and the
// real TypeScript compiler (installed from npm) type-checks them. The project's files are the
// tabs next to this one; the page mounts them into the container.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));
const text = async (file) => (await fetch(file)).text();

/** Run a command, stream its output into the log, and resolve with its exit code. */
async function run(wc, cmd, args) {
  log(`$ ${cmd} ${args.join(' ')}\n`, 'step');
  const proc = await wc.spawn(cmd, args);
  proc.output.pipeTo(new WritableStream({ write: (d) => log(d) }));
  return proc.exit;
}

try {
  const wc = await WebContainer.boot();
  await wc.mount({
    'package.json': { file: { contents: JSON.stringify({ name: 'ts-example', private: true, type: 'module', devDependencies: { typescript: '^6.0.3' } }, null, 2) } },
    'tsconfig.json': { file: { contents: await text('tsconfig.json') } },
    src: {
      directory: {
        'app.ts': { file: { contents: await text('app.ts') } },
        'geometry.ts': { file: { contents: await text('geometry.ts') } },
      },
    },
  });

  // 1. Run TypeScript directly.
  if ((await run(wc, 'node', ['src/app.ts'])) !== 0) throw new Error('node src/app.ts failed');

  // 2. Type-check with tsc. TypeScript 6, the last compiler written in JavaScript: TypeScript 7 is a
  // native (Go) binary, which can't run in a browser.
  if ((await run(wc, 'npm', ['install'])) !== 0) throw new Error('npm install failed');
  const ok = (await run(wc, 'npx', ['tsc', '-p', '.'])) === 0;
  log(ok ? 'tsc: no type errors\n' : 'tsc reported errors\n', ok ? 'ok' : 'err');

  // 3. Break a type on purpose: tsc catches it, while node still runs the file (types are only stripped).
  $('break').disabled = false;
  $('break').onclick = async () => {
    $('break').disabled = true;
    const src = await wc.fs.readFile('src/app.ts', 'utf-8');
    await wc.fs.writeFile('src/app.ts', src.replace('radius: 2', "radius: '2'"));
    log("\nchanged radius: 2 → radius: '2' in src/app.ts\n", 'step');
    await run(wc, 'npx', ['tsc', '-p', '.']);
    await run(wc, 'node', ['src/app.ts']);
  };
  document.body.dataset.status = ok ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
