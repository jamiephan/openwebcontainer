// The child processes of a PHP script, behind proc_open() and friends (see process.php). PHP reads
// them by polling: whenever it waits, Asyncify hands the event loop back and their output arrives.
import { invalidate } from './vfs.js';

const fs = require('fs');
const child_process = require('child_process');

const processes = new Map();
const waiters = new Set();
let nextId = 1;

const wake = () => {
  invalidate();
  for (const done of waiters) done();
};

/** Resolves after `ms`, or as soon as a child has something new. */
const wait = (ms) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve(true);
    };
    const timer = setTimeout(done, ms);
    waiters.add(done);
  });

/**
 * `command` is a shell command line or an argument list; `fds` says where each of 0, 1 and 2 go:
 * `'pipe'` (PHP reads or writes it), `'inherit'`, `{ file, append }` or `{ to: fd }`.
 */
function start({ command, cwd, env, fds }) {
  const options = { cwd: cwd || process.cwd(), env, stdio: fds.map((fd) => (fd === 'inherit' ? 'inherit' : 'pipe')) };
  const child = Array.isArray(command)
    ? child_process.spawn(command[0], command.slice(1), options)
    : child_process.spawn('/bin/sh', ['-c', command], options);
  const state = { child, output: { 1: [], 2: [] }, running: true, code: -1, signal: null };
  const id = nextId++;
  processes.set(id, state);

  for (const fd of [1, 2]) {
    let target = fds[fd];
    let into = fd;
    if (target?.to !== undefined) {
      into = target.to;
      target = fds[into];
    }
    if (target?.file !== undefined) {
      if (!target.append && into === fd) fs.writeFileSync(target.file, '');
      child[fd === 1 ? 'stdout' : 'stderr']?.on('data', (data) => fs.appendFileSync(target.file, data));
    } else {
      child[fd === 1 ? 'stdout' : 'stderr']?.on('data', (data) => {
        if (target === 'inherit') fs.writeSync(into, data);
        else state.output[into].push(data);
        wake();
      });
    }
  }
  if (fds[0]?.file !== undefined) child.stdin.end(fs.readFileSync(fds[0].file));
  // Writing to a child that has already exited is not an error here.
  child.stdin?.on('error', () => {});

  const finish = (code, signal) => {
    Object.assign(state, { running: false, code: signal ? -1 : code, signal });
    wake();
  };
  child.on('error', (e) => {
    state.output[2]?.push(Buffer.from(`${e.message}\n`));
    finish(127, null);
  });
  child.on('close', finish);
  return id;
}

/** What PHP reaches through vrzno_shared(); values cross as strings. */
export const processBridge = {
  owcProcStart: (json) => start(JSON.parse(json)),
  /** `[base64 data, at end]` of one output. */
  owcProcRead(id, fd, max) {
    const state = processes.get(id);
    const chunks = state.output[fd];
    let data = Buffer.concat(chunks);
    chunks.length = 0;
    if (data.length > max) {
      chunks.push(data.subarray(max));
      data = data.subarray(0, max);
    }
    return JSON.stringify([data.toString('base64'), !state.running && !chunks.length]);
  },
  owcProcWrite: (id, base64) => void processes.get(id).child.stdin?.write(Buffer.from(base64, 'base64')),
  owcProcEnd: (id) => void processes.get(id).child.stdin?.end(),
  owcProcStatus(id) {
    const { running, code, signal, child } = processes.get(id);
    return JSON.stringify([running, code, signal ? (require('os').constants.signals[signal] ?? 15) : 0, child.pid ?? 0]);
  },
  owcProcKill: (id, signal) => processes.get(id).child.kill(signal),
  owcSleep: wait,
  /** A sleep that children do not cut short. */
  owcPause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  owcSpawn(json) {
    const { command, cwd, env } = JSON.parse(json);
    const r = child_process.spawnSync('/bin/sh', ['-c', command], { cwd, env, stdio: ['inherit', 'pipe', 'inherit'] });
    invalidate();
    return JSON.stringify({ stdout: Buffer.from(r.stdout ?? []).toString('base64'), status: r.status ?? 1 });
  },
};
