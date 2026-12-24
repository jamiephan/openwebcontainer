// The smallest useful program: boot → mount → spawn → read output → exit code.
import { WebContainer } from '@openwebcontainer/nodejs';

const logEl = document.getElementById('log');
const log = (text, cls = '') => logEl.append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

try {
  // 1. Boot. One container per page; it registers the Service Worker and loads the WebAssembly kernel.
  const t0 = performance.now();
  const wc = await WebContainer.boot();
  log(`booted in ${Math.round(performance.now() - t0)} ms, workdir ${wc.workdir}\n`, 'step');

  // 2. Mount files into the working directory (a FileSystemTree, as in @webcontainer/api).
  await wc.mount({
    'index.js': {
      file: {
        contents: `
const os = require('node:os');
const { createHash } = require('node:crypto');
console.log('Hello from Node', process.version, 'on', os.platform());
console.log('sha256("hello") =', createHash('sha256').update('hello').digest('hex'));
console.error('this line went to stderr');
process.exitCode = 3;
`,
      },
    },
  });

  // 3. Spawn a process. `output` is a ReadableStream<string> of stdout + stderr.
  const proc = await wc.spawn('node', ['index.js']);
  proc.output.pipeTo(new WritableStream({ write: (chunk) => log(chunk) }));

  // 4. `exit` resolves with the exit code.
  const code = await proc.exit;
  log(`\nnode exited with code ${code}\n`, code === 3 ? 'ok' : 'err');

  // One-liners work too: node -e / -p, and every Node builtin is available.
  const p = await wc.spawn('node', ['-p', 'require("node:path").join("a", "..", "b", "c.txt")']);
  p.output.pipeTo(new WritableStream({ write: (chunk) => log(`node -p → ${chunk}`) }));
  await p.exit;
  document.body.dataset.status = code === 3 ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
