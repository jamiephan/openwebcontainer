const { AsyncLocalStorage, AsyncResource } = require('async_hooks');
const { EventEmitter } = require('events');
const als = new AsyncLocalStorage();
const log = [];
const L = (tag) => log.push(`${tag}=${JSON.stringify(als.getStore())}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = async () => { await sleep(1); throw new Error('x'); };
async function worker(name, ms) {
  L(name + ':start');
  await sleep(ms);
  L(name + ':after-await');
  await Promise.all([sleep(1), (async () => { await null; L(name + ':nested'); })()]);
  try { await fail(); } catch { L(name + ':catch'); }
  await new Promise((r) => process.nextTick(r)); L(name + ':nextTick');
  await new Promise((r) => setImmediate(r)); L(name + ':immediate');
  await new Promise((r) => queueMicrotask(r)); L(name + ':microtask');
  for await (const v of (async function* () { yield 1; await sleep(1); yield 2; })()) L(name + ':for-await-' + v);
  L(name + ':after-loop');
  await (await Promise.resolve(Promise.resolve(1))); L(name + ':double-await');
  return als.getStore();
}
(async () => {
  L('top');
  const [a, b] = await Promise.all([als.run({ id: 'A' }, () => worker('A', 5)), als.run({ id: 'B' }, () => worker('B', 2))]);
  L('top-after');
  log.push('results ' + a.id + b.id);
  als.run('then', () => { Promise.resolve().then(() => L('then-cb')); setTimeout(() => L('timeout-cb'), 3); });
  await sleep(10);
  const e = new EventEmitter();
  als.run('emitter-reg', () => e.on('ev', () => L('emitter-listener')));
  als.run('emitter-emit', () => e.emit('ev'));
  const bound = als.run('bound', () => AsyncLocalStorage.bind(() => L('bound-fn')));
  bound();
  const res = als.run('resource', () => new AsyncResource('X'));
  res.runInAsyncScope(() => L('resource-scope'));
  als.enterWith('entered'); await sleep(1); L('after-enterWith');
  als.exit(() => L('exit'));
  console.log(log.join('\n'));
})();
