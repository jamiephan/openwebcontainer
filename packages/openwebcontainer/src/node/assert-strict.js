// require('assert/strict') — the strict variant of the assert module.
import assert from './assert.js';

const strict = assert.strict;

export const {
  ok,
  fail,
  equal,
  notEqual,
  deepEqual,
  notDeepEqual,
  deepStrictEqual,
  notDeepStrictEqual,
  strictEqual,
  notStrictEqual,
  partialDeepStrictEqual,
  match,
  doesNotMatch,
  throws,
  rejects,
  doesNotThrow,
  doesNotReject,
  ifError,
  AssertionError,
  CallTracker,
  Assert,
} = strict;
export { strict };
export default strict;
