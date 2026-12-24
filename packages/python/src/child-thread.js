// The helper thread of children.js: starts child processes and reports what they do through shared
// memory, as frames of four 32-bit numbers (type, id, value, length) and `length` bytes.
import { spawn } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';

const ctrl = new Int32Array(workerData, 0, 4);
const ring = new Uint8Array(workerData, 16);
const put = (bytes) => {
  for (let at = 0; at < bytes.length; ) {
    const written = ctrl[0];
    const free = ring.length - (written - Atomics.load(ctrl, 1));
    if (!free) {
      Atomics.wait(ctrl, 1, written - ring.length);
      continue;
    }
    const start = (written >>> 0) % ring.length;
    const part = bytes.subarray(at, at + Math.min(free, ring.length - start));
    ring.set(part, start);
    at += part.length;
    Atomics.store(ctrl, 0, (written + part.length) | 0);
    Atomics.notify(ctrl, 0);
  }
};
const none = new Uint8Array(0);
const frame = (type, id, value, data = none) => {
  put(new Uint8Array(Int32Array.of(type, id, value, data.length).buffer));
  put(data);
};
const children = new Map();
parentPort.on('message', (m) => {
  const child = children.get(m.id);
  if (m.op === 'spawn') {
    const c = spawn(m.file, m.args, m.options);
    children.set(m.id, c);
    c.on('error', (e) => frame(1, m.id, 0, new TextEncoder().encode(e.code || 'EIO')));
    c.on('spawn', () => frame(0, m.id, c.pid));
    c.stdout?.on('data', (d) => frame(2, m.id, 1, d));
    c.stdout?.on('end', () => frame(3, m.id, 1));
    c.stderr?.on('data', (d) => frame(2, m.id, 2, d));
    c.stderr?.on('end', () => frame(3, m.id, 2));
    c.on('exit', (code, signal) => frame(4, m.id, code ?? 0, new TextEncoder().encode(signal || '')));
  } else if (m.op === 'write') child?.stdin?.write(m.data);
  else if (m.op === 'end') child?.stdin?.end();
});
