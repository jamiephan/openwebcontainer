// Mounted into the container as primes.js: counts the primes below LIMIT, split across N worker
// threads (`node primes.js <threads>`). Each worker gets a slice of the range and posts its count
// back; the main thread adds them up.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const os = require('node:os');

const LIMIT = 3_000_000;

function countPrimes(from, to) {
  let count = 0;
  for (let n = Math.max(2, from); n < to; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) {
      if (n % d === 0) {
        prime = false;
        break;
      }
    }
    if (prime) count++;
  }
  return count;
}

if (isMainThread) {
  const threads = Number(process.argv[2] || os.availableParallelism());
  const t0 = performance.now();
  const step = Math.ceil(LIMIT / threads);
  const jobs = Array.from({ length: threads }, (_, i) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: { from: i * step, to: Math.min(LIMIT, (i + 1) * step) } });
      worker.once('message', resolve).once('error', reject);
    }),
  );
  Promise.all(jobs).then((counts) => {
    const total = counts.reduce((a, b) => a + b, 0);
    console.log(JSON.stringify({ threads, total, ms: Math.round(performance.now() - t0), cpus: os.availableParallelism() }));
  });
} else {
  parentPort.postMessage(countPrimes(workerData.from, workerData.to));
}
