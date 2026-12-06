// Async context propagation for AsyncLocalStorage (Node's AsyncContextFrame semantics).
//
// Node gets this from V8; browsers have no engine support yet, so the runtime carries the
// current frame (a Map of AsyncLocalStorage -> store) across async boundaries itself:
//   * `await` — CommonJS modules and require()d ES modules are transformed at load time
//     (see await-transform.js): `await X` -> `__owc_r(__owc_c(), await __owc_w(X))`, which
//     restores the frame captured before the await on both fulfilment and rejection;
//   * Promise#then / catch / finally callbacks run in the frame current at registration;
//   * timers, setImmediate, process.nextTick and queueMicrotask capture the frame at scheduling;
//   * every event delivered by the kernel starts in the root (empty) frame.
// Native ES modules served to the browser are not transformed (their awaits don't propagate).

const ROOT = new Map();
export const ctx = { frame: ROOT };

export function rootFrame() {
  return ROOT;
}

/** Run `fn` with `frame` as the current frame, restoring the previous one afterwards. */
export function runInFrame(frame, fn, thisArg, args) {
  const prev = ctx.frame;
  ctx.frame = frame;
  try {
    return Reflect.apply(fn, thisArg, args);
  } finally {
    ctx.frame = prev;
  }
}

/** Wrap `fn` so it always runs in `frame` (default: the current frame). */
export function bindFrame(fn, frame = ctx.frame) {
  if (typeof fn !== 'function') return fn;
  return function (...args) {
    const prev = ctx.frame;
    ctx.frame = frame;
    try {
      return Reflect.apply(fn, this, args);
    } finally {
      ctx.frame = prev;
    }
  };
}

class AwaitRejection {
  constructor(error) {
    this.error = error;
  }
}

let installed = false;
const nativeThen = Promise.prototype.then;

export function installAsyncContext() {
  if (installed) return;
  installed = true;
  // Promise reactions registered through .then (also used by catch/finally, Promise.all, ...).
  Object.defineProperty(Promise.prototype, 'then', {
    configurable: true,
    writable: true,
    value: function then(onFulfilled, onRejected) {
      const frame = ctx.frame;
      return Reflect.apply(nativeThen, this, [
        typeof onFulfilled === 'function' ? bindFrame(onFulfilled, frame) : onFulfilled,
        typeof onRejected === 'function' ? bindFrame(onRejected, frame) : onRejected,
      ]);
    },
  });
  const nativeQueueMicrotask = globalThis.queueMicrotask;
  globalThis.queueMicrotask = function queueMicrotask(cb) {
    return nativeQueueMicrotask(typeof cb === 'function' ? bindFrame(cb) : cb);
  };

  // Hooks used by transformed code.
  Object.defineProperties(globalThis, {
    // capture the current frame
    __owc_c: { value: () => ctx.frame },
    // wrap an awaited value so rejections still reach __owc_r
    __owc_w: {
      value: (x) =>
        x !== null && (typeof x === 'object' || typeof x === 'function') && typeof x.then === 'function'
          ? Reflect.apply(nativeThen, Promise.resolve(x), [undefined, (e) => new AwaitRejection(e)])
          : x,
    },
    // restore the frame after an await resumes; rethrow rejections
    __owc_r: {
      value: (frame, v) => {
        ctx.frame = frame;
        if (v instanceof AwaitRejection) throw v.error;
        return v;
      },
    },
    // set the frame (for-await loops)
    __owc_s: {
      value: (frame) => {
        ctx.frame = frame;
      },
    },
  });
}

/** Reset to the root frame (entry point of every kernel-delivered event). */
export function enterRootFrame() {
  ctx.frame = ROOT;
}
