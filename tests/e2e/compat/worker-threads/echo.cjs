const { parentPort, workerData, isMainThread, threadId } = require('node:worker_threads');
parentPort.postMessage({ ready: true, workerData, isMainThread, threadIdPositive: threadId > 0, argv: process.argv.slice(2), file: require('path').basename(process.argv[1]) });
parentPort.on('message', (m) => {
  if (m === 'bye') {
    parentPort.close();
    return;
  }
  parentPort.postMessage({ pong: true, got: m, isBuffer: Buffer.isBuffer(m.buf), ctor: m.buf.constructor.name });
});
