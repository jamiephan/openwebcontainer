// serialization: 'advanced' IPC (structured clone semantics, used by Vitest's forks pool) and
// v8.serialize/deserialize round trips.
const { fork } = require('child_process');
const v8 = require('v8');
const { inspect } = require('util');

const cyclic = { name: 'cyclic' };
cyclic.self = cyclic;
const shared = { s: 1 };
const sample = {
  undef: undefined,
  nums: [NaN, -0, Infinity, 1.5],
  big: 123456789012345678901234567890n,
  date: new Date(0),
  re: /a+b/gi,
  map: new Map([['k', { v: 1 }], [2, 'two']]),
  set: new Set([1, 'x']),
  bytes: new Uint8Array([1, 2, 255]),
  floats: new Float64Array([0.5, -2]),
  buf: Buffer.from('hi'),
  err: new RangeError('bad range'),
  sparse: [1, , 3],
  twice: [shared, shared],
  cyclic,
};

const show = (label, v) => console.log(label, inspect(v, { depth: 4, sorted: true }));
const check = (label, v) => {
  show(label, { ...v, err: `${v.err.name}: ${v.err.message}` });
  console.log(label, 'types', v.buf.constructor.name, v.bytes.constructor.name, v.floats.constructor.name, v.err instanceof RangeError);
  console.log(label, 'refs', v.twice[0] === v.twice[1], v.cyclic.self === v.cyclic, 1 in v.sparse);
};

check('v8', v8.deserialize(v8.serialize(sample)));
let fnError;
try {
  v8.serialize({ f() {} });
} catch (e) {
  fnError = e.name;
}
console.log('v8 function ->', fnError);

const child = fork(__dirname + '/child.cjs', { serialization: 'advanced' });
child.on('message', (m) => {
  if (m.echo) {
    check('ipc', m.echo);
    child.send({ done: true, at: new Date(1000), ids: new Set([7]) });
  } else {
    show('child saw', m);
    child.disconnect();
  }
});
child.send(sample);
