import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import nodeFs from 'node:fs';
import constants, * as named from '../../src/node/constants.js';

const require = createRequire(import.meta.url);
// Loading node:tls (e.g. by another test in the same process) adds
// defaultCipherList to require('constants'); it's not part of the static table.
const nodeConstants = { ...require('constants') };
delete nodeConstants.defaultCipherList;

test('constants equal require("constants")', () => {
  const ours = { ...constants };
  delete ours.defaultCipherList;
  assert.deepEqual(ours, nodeConstants);
  assert.deepEqual(Object.keys(ours), Object.keys(nodeConstants));
  assert.ok(Object.isFrozen(constants));
});

test('named exports', () => {
  for (const k of Object.keys(nodeConstants)) assert.equal(named[k], nodeConstants[k], k);
  assert.deepEqual({ ...named.fsConstants }, { ...nodeFs.constants });
  assert.equal(named.fsConstants.O_CREAT, 64);
  assert.equal(named.fsConstants.COPYFILE_FICLONE, 2);
  assert.equal(constants.SIGINT, 2);
  assert.equal(constants.ENOENT, 2);
});
