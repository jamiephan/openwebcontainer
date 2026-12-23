// Everything a process can do with the outside world: each spawn() is a real process (a Web
// Worker) with its own argv, env, cwd, stdin and exit code.
import { WebContainer } from '@openwebcontainer/nodejs';

const logEl = document.getElementById('log');
const log = (text, cls = '') => logEl.append(Object.assign(document.createElement('span'), { className: cls, textContent: text + '\n' }));
const check = (label, ok) => {
  log(`${ok ? '✔' : '✘'} ${label}`, ok ? 'ok' : 'err');
  if (!ok) throw new Error(`check failed: ${label}`);
};

/** Spawn, collect all output, wait for exit. */
async function run(wc, cmd, args, options) {
  const proc = await wc.spawn(cmd, args, options);
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
  const code = await proc.exit;
  return { code, out: out.trim() };
}

try {
  const wc = await WebContainer.boot({ env: { GREETING: 'hello' } }); // env for every process

  // --- env and cwd
  log('env + cwd', 'step');
  await wc.fs.mkdir('work/sub', { recursive: true });
  const r1 = await run(wc, 'node', ['-p', '`${process.env.GREETING} ${process.env.NAME} from ${process.cwd()}`'], { cwd: 'work/sub', env: { NAME: 'world' } });
  log(`  ${r1.out}`);
  check('env and cwd applied', r1.out.startsWith('hello world from') && r1.out.endsWith('/work/sub'));

  // --- stdin: write to proc.input, close it for EOF
  log('stdin', 'step');
  const upper = await wc.spawn('node', ['-e', "let s=''; process.stdin.on('data', d => s += d).on('end', () => console.log(s.toUpperCase()))"]);
  let upperOut = '';
  upper.output.pipeTo(new WritableStream({ write: (d) => (upperOut += d) }));
  const stdin = upper.input.getWriter();
  await stdin.write('piped from ');
  await stdin.write('the page');
  await stdin.close();
  await upper.exit;
  log(`  ${upperOut.trim()}`);
  check('process read stdin to EOF', upperOut.includes('PIPED FROM THE PAGE'));

  // --- the shell: pipelines, redirections, && / ||, $(…)
  log('jsh pipelines', 'step');
  const r2 = await run(wc, 'jsh', ['-c', "printf 'b\\na\\nb\\nc\\n' | sort | uniq -c | sort -rn > counts.txt && head -1 counts.txt; echo files: $(ls | wc -l)"]);
  log(`  ${r2.out.replace(/\n/g, '\n  ')}`);
  check('pipeline output', /2 b/.test(r2.out));

  // --- child_process inside Node
  log('child_process', 'step');
  const r3 = await run(wc, 'node', ['-e', `
    const { execSync, spawn } = require('child_process');
    console.log('execSync:', execSync('echo nested').toString().trim());
    spawn('node', ['-e', 'process.exit(7)']).on('exit', (code) => console.log('child exit code:', code));
  `]);
  log(`  ${r3.out.replace(/\n/g, '\n  ')}`);
  check('nested processes', r3.out.includes('execSync: nested') && r3.out.includes('child exit code: 7'));

  // --- exit codes and signals
  log('exit codes + kill()', 'step');
  check('exit code is passed through', (await run(wc, 'node', ['-e', 'process.exit(42)'])).code === 42);
  check('unknown command → 127', (await run(wc, 'no-such-command', [])).code === 127);
  const server = await wc.spawn('node', ['-e', "process.on('SIGTERM', () => { console.log('got SIGTERM, cleaning up'); process.exit(0) }); setInterval(() => {}, 1000)"]);
  let serverOut = '';
  server.output.pipeTo(new WritableStream({ write: (d) => (serverOut += d) }));
  await new Promise((r) => setTimeout(r, 300));
  server.kill('SIGTERM'); // default is SIGKILL
  const code = await server.exit;
  log(`  ${serverOut.trim()} (exit ${code})`);
  check('SIGTERM handler ran', serverOut.includes('got SIGTERM') && code === 0);

  log(`processes now: ${JSON.stringify((await wc.stats()).processes.map((p) => p.argv.join(' ')))}`);
  document.body.dataset.status = 'done';
} catch (e) {
  log(e.stack || String(e), 'err');
  document.body.dataset.status = 'error';
}
