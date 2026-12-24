import test from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar } from '../src/cookies.js';

test('stores, replaces, scopes by path, expires and deletes', () => {
  let now = 1000;
  const jar = new CookieJar(() => now);
  jar.store('sid=a=b; Path=/; HttpOnly', '/login');
  jar.store('sid=c; Path=/', '/');
  jar.store('admin=1', '/admin/login?x=1');
  jar.store('short=1; Path=/; Max-Age=5', '/');
  jar.store('malformed', '/');
  assert.equal(jar.header('/'), 'sid=c; short=1');
  assert.equal(jar.header('/admin/users'), 'admin=1; sid=c; short=1');
  assert.equal(jar.header('/administrator'), 'sid=c; short=1');
  now += 5000;
  assert.equal(jar.header('/'), 'sid=c');
  jar.store('sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT', '/logout');
  assert.equal(jar.header('/'), '');
});
