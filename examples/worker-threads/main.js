// CPU-bound work on several cores: each `worker_threads` Worker in the container is a real Web
// Worker, so they run in parallel. The same job runs with 1, 2 and 4 threads (and as many as the
// machine has), and the page charts the wall-clock times.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

async function run(wc, threads) {
  log(`$ node primes.js ${threads}\n`, 'step');
  const proc = await wc.spawn('node', ['primes.js', String(threads)]);
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
  if ((await proc.exit) !== 0) throw new Error(out);
  log(out);
  return JSON.parse(out);
}

function chart(results) {
  const max = Math.max(...results.map((r) => r.ms));
  $('chart').replaceChildren(
    ...results.map((r) => {
      const row = document.createElement('div');
      row.className = 'bar';
      row.innerHTML = `<span>${r.threads} thread${r.threads > 1 ? 's' : ''}</span><i style="width:${(r.ms / max) * 100}%"></i><b>${r.ms} ms</b>`;
      return row;
    }),
  );
}

try {
  const wc = await WebContainer.boot();
  await wc.mount({ 'primes.js': { file: { contents: await (await fetch('primes.js')).text() } } });
  const cpus = navigator.hardwareConcurrency || 4;
  const counts = [...new Set([1, 2, 4, cpus])].sort((a, b) => a - b);
  const results = [];
  for (const threads of counts) {
    results.push(await run(wc, threads));
    chart(results);
  }
  if (new Set(results.map((r) => r.total)).size !== 1) throw new Error('the threads disagree on the count');
  const speedup = results[0].ms / Math.min(...results.map((r) => r.ms));
  log(`${results[0].total} primes below 3,000,000 · best speed-up ${speedup.toFixed(1)}× on ${cpus} logical CPUs\n`, 'ok');
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
