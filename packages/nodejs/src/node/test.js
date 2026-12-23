// node:test — a compact implementation of the core API (test/describe/it/hooks/mock.fn)
// with spec-style output, enough for typical `node --test` / `import test from 'node:test'`.
import process from '../runtime/process-core.js';
import util from './util.js';

const root = { name: '<root>', tests: [], before: [], after: [], beforeEach: [], afterEach: [], parent: null };
let current = root;
let scheduled = false;
let held = 0; // > 0 while `node --test` is still loading test files (see hold())
const stats = { pass: 0, fail: 0, skip: 0, todo: 0 };
const start = performance.now();

function schedule() {
  if (scheduled) return;
  scheduled = true;
  if (!held) setTimeout(run, 0);
}

/**
 * `node --test` loads every test file before the report starts (the runtime runs them in one
 * process, like `--test-isolation=none`): hold() defers the run, and the returned function lets it
 * start once all files are loaded.
 */
function hold() {
  held++;
  return () => {
    if (--held === 0 && scheduled) setTimeout(run, 0);
  };
}

function add(kind, name, opts, fn) {
  if (typeof name === 'function') {
    fn = name;
    name = fn.name || '<anonymous>';
    opts = {};
  } else if (typeof opts === 'function') {
    fn = opts;
    opts = {};
  }
  const node = { kind, name, opts: opts || {}, fn, tests: [], before: [], after: [], beforeEach: [], afterEach: [], parent: current };
  current.tests.push(node);
  if (kind === 'suite' && fn) {
    const prev = current;
    current = node;
    try {
      fn();
    } finally {
      current = prev;
    }
  }
  schedule();
  return Promise.resolve();
}

export function test(name, opts, fn) {
  return add('test', name, opts, fn);
}
export function describe(name, opts, fn) {
  return add('suite', name, opts, fn);
}
export const it = test;
export const suite = describe;
test.skip = (n, o, f) => add('test', n, { ...(typeof o === 'object' ? o : {}), skip: true }, typeof o === 'function' ? o : f);
test.todo = (n, o, f) => add('test', n, { ...(typeof o === 'object' ? o : {}), todo: true }, typeof o === 'function' ? o : f);
test.only = test;
// Node 26: passes when the test fails, fails when it passes.
test.expectFailure = (n, o, f) => add('test', n, { ...(typeof o === 'object' ? o : {}), expectFailure: true }, typeof o === 'function' ? o : f);
describe.skip = (n, o, f) => add('suite', n, { skip: true }, typeof o === 'function' ? o : f);
describe.only = describe;
it.skip = test.skip;
it.todo = test.todo;
it.only = test;
it.expectFailure = test.expectFailure;
export const expectFailure = test.expectFailure;

/** Node 26: the context of the test currently running (undefined outside tests). */
let activeContext;
export function getTestContext() {
  return activeContext;
}

export const before = (fn) => current.before.push(fn);
export const after = (fn) => current.after.push(fn);
export const beforeEach = (fn) => current.beforeEach.push(fn);
export const afterEach = (fn) => current.afterEach.push(fn);

function hooks(node, key) {
  const list = [];
  for (let n = node; n; n = n.parent) list.unshift(...n[key]);
  return list;
}

const green = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[39m` : s);
const red = (s) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[39m` : s);
const gray = (s) => (process.stdout.isTTY ? `\x1b[90m${s}\x1b[39m` : s);

async function runNode(node, depth) {
  const pad = '  '.repeat(depth);
  if (node.kind === 'suite') {
    process.stdout.write(`${pad}▶ ${node.name}\n`);
    if (node.opts.skip) return;
    for (const h of node.before) await h();
    for (const t of node.tests) await runNode(t, depth + 1);
    for (const h of node.after) await h();
    process.stdout.write(`${pad}${green('▶')} ${node.name}\n`);
    return;
  }
  if (node.opts.skip || node.opts.todo) {
    stats[node.opts.skip ? 'skip' : 'todo']++;
    process.stdout.write(`${pad}${gray('﹣')} ${node.name} ${gray(node.opts.skip ? '# SKIP' : '# TODO')}\n`);
    return;
  }
  const t0 = performance.now();
  const ctx = {
    name: node.name,
    signal: new AbortController().signal,
    diagnostic(m) {
      process.stdout.write(`${pad}  ${gray('# ' + m)}\n`);
    },
    skip() {
      node.opts.skip = true;
    },
    todo() {
      node.opts.todo = true;
    },
    test: (n, o, f) => {
      const child = { kind: 'test', name: typeof n === 'string' ? n : 'subtest', opts: {}, fn: typeof n === 'function' ? n : typeof o === 'function' ? o : f, tests: [], before: [], after: [], beforeEach: [], afterEach: [], parent: node };
      return runNode(child, depth + 1);
    },
    mock,
    assert: globalThis.__owc_builtin?.('assert'),
  };
  const expectFailure = !!node.opts.expectFailure;
  const suffix = expectFailure ? ` ${gray('# EXPECTED FAILURE')}` : '';
  const prevContext = activeContext;
  activeContext = ctx;
  let error;
  let failed = false;
  try {
    for (const h of hooks(node.parent, 'beforeEach')) await h(ctx);
    if (node.fn) {
      if (node.fn.length >= 2) {
        await new Promise((resolve, reject) => node.fn(ctx, (err) => (err ? reject(err) : resolve())));
      } else {
        await node.fn(ctx);
      }
    }
    for (const h of hooks(node.parent, 'afterEach')) await h(ctx);
  } catch (e) {
    failed = true;
    error = e;
  } finally {
    activeContext = prevContext;
  }
  if (expectFailure) {
    failed = !failed;
    error = failed ? 'test was expected to fail but passed' : undefined;
  }
  const time = gray(`(${(performance.now() - t0).toFixed(6)}ms)`);
  if (!failed) {
    stats.pass++;
    process.stdout.write(`${pad}${green('✔')} ${node.name} ${time}${suffix}\n`);
  } else {
    stats.fail++;
    process.stdout.write(`${pad}${red('✖')} ${node.name} ${time}${suffix}\n`);
    process.stdout.write(util.inspect(error, { colors: !!process.stdout.isTTY }).replace(/^/gm, pad + '  ') + '\n');
  }
}

async function run() {
  for (const h of root.before) await h();
  for (const t of root.tests) await runNode(t, 0);
  for (const h of root.after) await h();
  const ms = (performance.now() - start).toFixed(6);
  const total = stats.pass + stats.fail + stats.skip + stats.todo;
  process.stdout.write(
    [`ℹ tests ${total}`, `ℹ suites 0`, `ℹ pass ${stats.pass}`, `ℹ fail ${stats.fail}`, `ℹ cancelled 0`, `ℹ skipped ${stats.skip}`, `ℹ todo ${stats.todo}`, `ℹ duration_ms ${ms}`].map((l) => gray(l)).join('\n') + '\n',
  );
  if (stats.fail) process.exitCode = 1;
}

function fnMock(impl = () => {}) {
  const calls = [];
  let implementation = impl;
  const f = function (...args) {
    let result;
    let error;
    try {
      result = implementation.apply(this, args);
    } catch (e) {
      error = e;
    }
    calls.push({ arguments: args, result, error, this: this });
    if (error) throw error;
    return result;
  };
  f.mock = {
    calls,
    callCount: () => calls.length,
    mockImplementation(i) {
      implementation = i;
    },
    mockImplementationOnce(i) {
      const prev = implementation;
      implementation = function (...a) {
        implementation = prev;
        return i.apply(this, a);
      };
    },
    resetCalls() {
      calls.length = 0;
    },
    restore() {},
  };
  return f;
}

export const mock = {
  fn: fnMock,
  method(obj, name, impl) {
    const orig = obj[name];
    const m = fnMock(impl || orig);
    m.mock.restore = () => {
      obj[name] = orig;
    };
    obj[name] = m;
    return m;
  },
  reset() {},
  restoreAll() {},
  timers: { enable() {}, reset() {}, tick() {}, runAll() {} },
};

export function run_() {
  return { on() {}, [Symbol.asyncIterator]: async function* () {} };
}

test.test = test;
test.describe = describe;
test.it = it;
test.suite = suite;
test.before = before;
test.after = after;
test.beforeEach = beforeEach;
test.afterEach = afterEach;
test.mock = mock;
test.getTestContext = getTestContext;
test.run = run_;
Object.defineProperty(test, '_owcHold', { value: hold });
export { run_ as run };
export default test;
