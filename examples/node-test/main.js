// Run a test suite with Node's built-in test runner (`node --test`), show its report, and read the
// pass/fail counts from its summary. "Break the code" edits cart.js and runs the tests again.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));
const text = async (file) => (await fetch(file)).text();

async function test(wc) {
  $('log').replaceChildren();
  log('$ node --test\n', 'step');
  const proc = await wc.spawn('node', ['--test'], { env: { FORCE_COLOR: '0' } });
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (log(d), (out += d)) }));
  const code = await proc.exit;
  // The spec reporter ends with a summary: "ℹ tests 7", "ℹ pass 6", "ℹ fail 0", …
  const count = (what) => Number(out.match(new RegExp(`${what} (\\d+)`))?.[1] ?? 0);
  $('summary').replaceChildren(
    ...['pass', 'fail', 'todo'].map((k) => Object.assign(document.createElement('span'), { className: `badge ${k}`, textContent: `${count(k)} ${k}` })),
  );
  log(`\nexit code ${code}\n`, code === 0 ? 'ok' : 'err');
  return code;
}

try {
  const wc = await WebContainer.boot();
  await wc.mount({
    'package.json': { file: { contents: JSON.stringify({ name: 'node-test-example', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) } },
    'cart.js': { file: { contents: await text('cart.js') } },
    'cart.test.js': { file: { contents: await text('cart.test.js') } },
  });
  const code = await test(wc);

  $('rerun').onclick = () => test(wc);
  $('break').onclick = async () => {
    const src = await wc.fs.readFile('cart.js', 'utf-8');
    await wc.fs.writeFile('cart.js', src.replace('item.qty += qty;', 'item.qty = qty; // bug: overwrites instead of adding'));
    $('break').disabled = true;
    await test(wc);
  };
  $('rerun').disabled = $('break').disabled = false;
  document.body.dataset.status = code === 0 ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
