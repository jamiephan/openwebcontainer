import { Worker, parentPort, isMainThread } from 'node:worker_threads';
parentPort.postMessage({ isMainThread, meta: typeof import.meta.url });
const inner = new Worker(`require('worker_threads').parentPort.postMessage('from the inner worker')`, { eval: true });
inner.on('message', (m) => parentPort.postMessage(m));
inner.on('exit', (c) => parentPort.postMessage('inner exit ' + c));
