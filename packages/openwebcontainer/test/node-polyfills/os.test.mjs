import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeOs from 'node:os';
import os, * as named from '../../src/node/os.js';

test('API surface matches node', () => {
  for (const k of Object.keys(nodeOs)) {
    assert.ok(k in os, `missing ${k}`);
    assert.equal(typeof os[k], typeof nodeOs[k], k);
    assert.equal(named[k], os[k], `named export ${k}`);
  }
});

test('constants match real Linux node', () => {
  assert.deepEqual({ ...os.constants.errno }, { ...nodeOs.constants.errno });
  assert.deepEqual({ ...os.constants.signals }, { ...nodeOs.constants.signals });
  assert.deepEqual({ ...os.constants.priority }, { ...nodeOs.constants.priority });
  assert.deepEqual({ ...os.constants.dlopen }, { ...nodeOs.constants.dlopen });
  assert.equal(os.constants.UV_UDP_REUSEADDR, nodeOs.constants.UV_UDP_REUSEADDR);
  assert.deepEqual(Object.keys(os.constants), Object.keys(nodeOs.constants));
  assert.equal(os.constants.signals.SIGINT, 2);
  assert.equal(os.constants.signals.SIGTERM, 15);
  assert.equal(os.constants.signals.SIGKILL, 9);
  assert.equal(os.constants.errno.ENOENT, 2);
});

test('static values', () => {
  assert.equal(os.EOL, '\n');
  assert.equal(os.devNull, '/dev/null');
  assert.equal(os.platform(), 'linux');
  assert.equal(os.type(), 'Linux');
  assert.equal(os.arch(), 'x64');
  assert.equal(os.machine(), 'x86_64');
  assert.equal(os.endianness(), 'LE');
  assert.equal(os.hostname(), 'openwebcontainer');
  assert.equal(typeof os.release(), 'string');
  assert.equal(typeof os.version(), 'string');
  assert.deepEqual(os.loadavg(), [0, 0, 0]);
  assert.equal(`${os.hostname}`, 'openwebcontainer');
  assert.equal(`${os.platform}`, 'linux');
});

test('env-dependent values', () => {
  const saved = process.env.HOME;
  const savedT = process.env.TMPDIR;
  try {
    process.env.HOME = '/home/test';
    assert.equal(os.homedir(), '/home/test');
    delete process.env.HOME;
    assert.equal(os.homedir(), '/home');
    delete process.env.TMPDIR; delete process.env.TMP; delete process.env.TEMP;
    assert.equal(os.tmpdir(), '/tmp');
    process.env.TMPDIR = '/var/tmp/';
    assert.equal(os.tmpdir(), '/var/tmp');
  } finally {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    if (savedT === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedT;
  }
});

test('shapes of cpus/memory/network/userInfo', () => {
  const cpus = os.cpus();
  const expected = globalThis.navigator?.hardwareConcurrency || 4;
  assert.equal(cpus.length, expected);
  assert.equal(os.availableParallelism(), expected);
  for (const c of cpus) {
    assert.equal(c.model, 'Virtual CPU');
    assert.equal(typeof c.speed, 'number');
    assert.deepEqual(Object.keys(c.times), Object.keys(nodeOs.cpus()[0].times));
  }
  assert.ok(os.totalmem() > 0 && Number.isInteger(os.totalmem()));
  assert.ok(os.freemem() >= 0 && os.freemem() <= os.totalmem());
  assert.ok(os.uptime() > 0);
  const ni = os.networkInterfaces();
  assert.deepEqual(Object.keys(ni), ['lo']);
  assert.deepEqual(Object.keys(ni.lo[0]), Object.keys(nodeOs.networkInterfaces().lo[0]));
  const ui = os.userInfo();
  assert.deepEqual(Object.keys(ui).sort(), Object.keys(nodeOs.userInfo()).sort());
  assert.ok(os.userInfo({ encoding: 'buffer' }).username instanceof Uint8Array);
});

test('getPriority/setPriority', () => {
  assert.equal(os.getPriority(), 0);
  os.setPriority(5);
  assert.equal(os.getPriority(), 5);
  os.setPriority(123, -3);
  assert.equal(os.getPriority(123), -3);
  assert.throws(() => os.setPriority(100), { code: 'ERR_OUT_OF_RANGE' });
  os.setPriority(0);
});

test('works without process global', () => {
  const saved = globalThis.process;
  try {
    globalThis.process = undefined;
    assert.equal(os.homedir(), '/home');
    assert.equal(os.tmpdir(), '/tmp');
    assert.equal(os.platform(), 'linux');
    assert.equal(os.userInfo().uid, 1000);
  } finally {
    globalThis.process = saved;
  }
});
