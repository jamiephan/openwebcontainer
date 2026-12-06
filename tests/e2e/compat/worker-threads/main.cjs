// worker_threads behaviour, step by step (each step waits for the previous one to finish).
const wt = require('node:worker_threads');
const { isMainThread, threadId, MessageChannel, BroadcastChannel, setEnvironmentData, SHARE_ENV, parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');

const steps = [];
const step = (name, fn) => steps.push([name, fn]);
// Record each worker's exit from the start: a fast worker can exit before a step gets to wait for it.
class Worker extends wt.Worker {
  constructor(...args) {
    super(...args);
    this.exited = new Promise((resolve) => this.once('exit', resolve));
  }
}
const done = (w) => w.exited;

step('main thread info', async () => {
  console.log('isMainThread', isMainThread, 'threadId', threadId, 'parentPort', parentPort, 'workerData', workerData);
});

step('file worker: workerData, messages both ways, online, exit code', async () => {
  const w = new Worker(path.join(__dirname, 'echo.cjs'), { workerData: { hello: 'world', n: [1, 2, 3] }, argv: ['a1'] });
  console.log('threadId is a number', typeof w.threadId === 'number' && w.threadId > 0);
  w.on('online', () => console.log('online'));
  const got = [];
  w.on('message', (m) => {
    got.push(m);
    if (m.ready) w.postMessage({ ping: 42, buf: new Uint8Array([7, 8, 9]), map: new Map([['k', 'v']]), date: new Date(0) });
    if (m.pong) w.postMessage('bye');
  });
  const code = await done(w);
  for (const m of got) console.log('from worker:', m);
  console.log('exit', code, 'threadId after exit', w.threadId);
});

step('eval worker', async () => {
  const w = new Worker(`const { parentPort, workerData } = require('worker_threads'); parentPort.postMessage(workerData * 2);`, { eval: true, workerData: 21 });
  w.on('message', (m) => console.log('eval says', m));
  console.log('exit', await done(w));
});

step('process.exit in worker: earlier messages arrive first', async () => {
  const w = new Worker(`const { parentPort } = require('worker_threads'); for (let i = 0; i < 3; i++) parentPort.postMessage(i); process.on('exit', (c) => parentPort.postMessage('exit handler ' + c)); process.exit(5);`, { eval: true });
  w.on('message', (m) => console.log('msg', m));
  console.log('exit', await done(w));
});

step('uncaught error in worker', async () => {
  const w = new Worker(`throw new TypeError('boom from worker')`, { eval: true });
  w.on('error', (e) => console.log('error event:', e instanceof Error, e.name, e.message));
  console.log('exit', await done(w));
});

step('unhandled rejection in worker', async () => {
  const w = new Worker(`Promise.reject(new RangeError('rejected in worker'))`, { eval: true });
  w.on('error', (e) => console.log('error event:', e.name, e.message));
  console.log('exit', await done(w));
});

step('SharedArrayBuffer + Atomics.wait blocks the main thread until the worker notifies', async () => {
  const sab = new SharedArrayBuffer(8);
  const ia = new Int32Array(sab);
  const w = new Worker(`const { workerData } = require('worker_threads'); const ia = new Int32Array(workerData); setTimeout(() => { Atomics.store(ia, 1, 1234); Atomics.store(ia, 0, 1); Atomics.notify(ia, 0); }, 50);`, { eval: true, workerData: sab });
  const r = Atomics.wait(ia, 0, 0, 10000); // synchronous: the worker must run while we block
  console.log('wait result', r, 'value', ia[1]);
  console.log('exit', await done(w));
});

step('WebAssembly.Memory (shared) and Module cross threads', async () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11]);
  const mod = new WebAssembly.Module(bytes);
  const w = new Worker(`const { parentPort } = require('worker_threads'); parentPort.once('message', ({ memory, mod }) => { new Uint8Array(memory.buffer)[0] = 99; const add = new WebAssembly.Instance(mod).exports.add; parentPort.postMessage(add(2, 3)); });`, { eval: true });
  w.postMessage({ memory, mod });
  const sum = await new Promise((r) => w.once('message', r));
  console.log('wasm add in worker', sum, 'shared byte', new Uint8Array(memory.buffer)[0]);
  await done(w);
});

step('MessageChannel port transferred to a worker', async () => {
  const { port1, port2 } = new MessageChannel();
  const w = new Worker(`const { workerData } = require('worker_threads'); workerData.port.on('message', (m) => { workerData.port.postMessage('port got ' + m); workerData.port.close(); });`, { eval: true, workerData: { port: port2 }, transferList: [port2] });
  port1.postMessage('hi');
  console.log(await new Promise((r) => port1.once('message', r)));
  port1.close();
  console.log('exit', await done(w));
});

step('terminate()', async () => {
  const w = new Worker(`setInterval(() => {}, 1000); require('worker_threads').parentPort.postMessage('started')`, { eval: true });
  await new Promise((r) => w.once('message', r));
  const exitEvent = done(w);
  console.log('terminate resolved with', await w.terminate());
  console.log('exit event', await exitEvent);
});

step('env is a copy; SHARE_ENV and env option', async () => {
  process.env.OWC_WT = 'parent';
  const w = new Worker(`const { parentPort } = require('worker_threads'); parentPort.postMessage([process.env.OWC_WT, process.env.ONLY_THIS]); process.env.OWC_WT = 'changed';`, { eval: true });
  console.log('worker saw', await new Promise((r) => w.once('message', r)));
  await done(w);
  console.log('parent still', process.env.OWC_WT);
  const w2 = new Worker(`require('worker_threads').parentPort.postMessage([process.env.OWC_WT, process.env.ONLY_THIS])`, { eval: true, env: { ONLY_THIS: 1 } });
  console.log('custom env', await new Promise((r) => w2.once('message', r)));
  await done(w2);
  console.log('SHARE_ENV is a symbol', typeof SHARE_ENV);
});

step('environment data, argv, execArgv, chdir', async () => {
  setEnvironmentData('config', { a: 1 });
  const w = new Worker(`const wt = require('worker_threads'); wt.parentPort.postMessage({ env: wt.getEnvironmentData('config'), argv: process.argv.slice(2), isMain: wt.isMainThread, chdir: (() => { try { process.chdir('/'); return 'ok'; } catch (e) { return e.code; } })() })`, { eval: true, argv: ['x', 1] });
  console.log(await new Promise((r) => w.once('message', r)));
  await done(w);
});

step('stdout: true captures worker output', async () => {
  const w = new Worker(`console.log('line from worker'); console.error('err from worker');`, { eval: true, stdout: true, stderr: true });
  let out = '';
  let err = '';
  w.stdout.on('data', (d) => (out += d));
  w.stderr.on('data', (d) => (err += d));
  await done(w);
  await new Promise((r) => setTimeout(r, 50));
  console.log('captured', JSON.stringify(out), JSON.stringify(err));
});

step('ESM worker and nested worker', async () => {
  const w = new Worker(new URL('./nested.mjs', 'file://' + __filename));
  w.on('message', (m) => console.log('esm worker:', m));
  console.log('exit', await done(w));
});

step('BroadcastChannel between threads', async () => {
  const bc = new BroadcastChannel('chan');
  const w = new Worker(`const { BroadcastChannel } = require('worker_threads'); const bc = new BroadcastChannel('chan'); bc.onmessage = (e) => { bc.postMessage('echo ' + e.data); bc.close(); };`, { eval: true });
  w.on('online', () => setTimeout(() => bc.postMessage('hello'), 100));
  const m = await new Promise((r) => (bc.onmessage = (e) => r(e.data)));
  console.log('broadcast', m);
  bc.close();
  await done(w);
});

step('bad filename errors', async () => {
  for (const f of ['echo.cjs', 42]) {
    try {
      new Worker(f);
    } catch (e) {
      console.log('error', e.code);
    }
  }
});

step('unref() lets the process exit', async () => {
  const w = new Worker(`setInterval(() => {}, 1000)`, { eval: true });
  w.unref();
  process.on('exit', (c) => console.log('main exiting with', c));
});

(async () => {
  for (const [name, fn] of steps) {
    console.log(`--- ${name}`);
    await fn();
  }
})();
