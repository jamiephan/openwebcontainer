// Runtime core shared by every Node.js builtin running inside a process worker:
//  - synchronous syscalls to the kernel (SharedArrayBuffer + Atomics.wait)
//  - asynchronous messages to the kernel
//  - dispatch of kernel -> process messages
//  - event-loop liveness tracking (a worker never "exits" by itself, Node does when idle)
import { enterRootFrame } from './async-context.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
// Captured up-front: the bootstrap hides worker-only globals (self, postMessage, ...) from programs.
const post = globalThis.postMessage.bind(globalThis);
export { post };

export const rt = {
  init: null, // process init data from the kernel
  config: null, // { cid, vmBase, proxyUrl, origin, ... }
  wasm: null, // owc-wasm exports (Hasher, ZStream, ...)
  ctrl: null,
  data: null,
  handlers: new Map(), // message type -> fn(msg, bin)
  refs: 0,
  exiting: false,
  exitCheckScheduled: false,
  onIdle: null, // set by process.js: called when no refs remain
};

const HEADER = 16;

export function setupChannel(sab) {
  rt.ctrl = new Int32Array(sab, 0, 4);
  rt.data = new Uint8Array(sab, HEADER);
}

function encode(obj, bin) {
  const json = enc.encode(JSON.stringify(obj));
  const binLen = bin ? bin.byteLength : 0;
  const out = new Uint8Array(4 + json.length + binLen);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  if (binLen) out.set(bin instanceof Uint8Array ? bin : new Uint8Array(bin.buffer || bin, bin.byteOffset || 0, binLen), 4 + json.length);
  return out;
}

function decode(buf) {
  const n = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, true);
  const json = JSON.parse(dec.decode(buf.subarray(4, 4 + n)));
  return { json, bin: buf.subarray(4 + n) };
}

function waitResponse() {
  const ctrl = rt.ctrl;
  while (Atomics.load(ctrl, 0) === 1) Atomics.wait(ctrl, 0, 1);
  const total = ctrl[1];
  const len = ctrl[2];
  let resp;
  if (len >= total) {
    resp = rt.data.slice(0, total);
  } else {
    resp = new Uint8Array(total);
    resp.set(rt.data.subarray(0, len), 0);
    let off = len;
    while (off < total) {
      Atomics.store(ctrl, 0, 1);
      post({ t: 'more' });
      while (Atomics.load(ctrl, 0) === 1) Atomics.wait(ctrl, 0, 1);
      const l = ctrl[2];
      resp.set(rt.data.subarray(0, l), off);
      off += l;
    }
  }
  Atomics.store(ctrl, 0, 0);
  return resp;
}

/** Synchronous syscall. Returns { value, bin } or throws a Node-style error. */
export function sysRaw(op, args, bin) {
  const req = encode({ op, ...args }, bin);
  Atomics.store(rt.ctrl, 0, 1);
  post({ t: 'sys', req }, [req.buffer]);
  const { json, bin: rbin } = decode(waitResponse());
  if (json.err) throw makeError(json.err);
  return { value: json.ok, bin: rbin };
}

/**
 * Synchronous call served by the JS host in the kernel worker instead of the kernel (work that is asynchronous
 * there, e.g. TypeScript stripping with amaro). Same frame format and errors as sysRaw.
 */
export function hostSysRaw(op, args, bin) {
  const req = encode({ op, ...args }, bin);
  Atomics.store(rt.ctrl, 0, 1);
  post({ t: 'hostSys', req }, [req.buffer]);
  const { json, bin: rbin } = decode(waitResponse());
  if (json.err) {
    if (json.err.name !== 'SyntaxError') throw makeError(json.err);
    const e = new SyntaxError(json.err.message);
    if (json.err.code) e.code = json.err.code;
    throw e;
  }
  return { value: json.ok, bin: rbin };
}

export function sys(op, args = {}, bin) {
  return sysRaw(op, args, bin).value;
}

/** Fire-and-forget message to the kernel. */
export function msg(op, args = {}, bin) {
  const req = encode({ op, ...args }, bin);
  post({ t: 'msg', req }, [req.buffer]);
}

export function makeError(e) {
  const err = new Error(e.message || e.code);
  if (e.code) err.code = e.code;
  if (typeof e.errno === 'number') err.errno = e.errno;
  if (e.syscall) err.syscall = e.syscall;
  if (e.path != null) err.path = e.path;
  return err;
}

export function on(type, fn) {
  rt.handlers.set(type, fn);
}

export function dispatch(m, bin) {
  const h = rt.handlers.get(m.t);
  if (!h) return;
  // Events from the kernel (I/O, sockets, child processes) start in the root async context.
  enterRootFrame();
  h(m, bin);
}

// ---------------------------------------------------------------------------
// Event loop liveness
// ---------------------------------------------------------------------------

const mc = new MessageChannel();
const macroQueue = [];
mc.port1.onmessage = () => {
  const fn = macroQueue.shift();
  if (fn) fn();
};
/** Schedule a macrotask (runs after microtasks, without setTimeout's clamping). */
export function macrotask(fn) {
  macroQueue.push(fn);
  mc.port2.postMessage(0);
}

export function ref() {
  rt.refs++;
}

export function unref() {
  rt.refs--;
  if (rt.refs <= 0) scheduleExitCheck();
}

export function scheduleExitCheck() {
  if (rt.exitCheckScheduled || rt.exiting) return;
  rt.exitCheckScheduled = true;
  macrotask(() => {
    // second hop so freshly-queued microtasks/macrotasks get a chance to add refs
    macrotask(() => {
      rt.exitCheckScheduled = false;
      if (rt.refs <= 0 && !rt.exiting && rt.onIdle) rt.onIdle();
    });
  });
}

/** Keep the process alive while `promise` is pending. */
/**
 * Keep the event loop alive until `promise` settles. Returns a derived promise (not the original):
 * attaching our own rejection handler to the original would mark a rejection as handled and hide
 * it from the unhandled-rejection reporting (e.g. an import() whose module throws).
 */
export function track(promise) {
  ref();
  let released = false;
  const done = () => {
    if (!released) {
      released = true;
      unref();
    }
  };
  return promise.then(
    (v) => {
      done();
      return v;
    },
    (e) => {
      done();
      throw e;
    },
  );
}

export { encode, decode, enc as textEncoder, dec as textDecoder };
