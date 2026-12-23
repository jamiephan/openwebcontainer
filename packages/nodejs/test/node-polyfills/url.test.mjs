import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeUrl from 'node:url';
import url, * as named from '../../src/node/url.js';

process.removeAllListeners('warning');
process.on('warning', () => {});

const FIELDS = ['protocol', 'slashes', 'auth', 'host', 'port', 'hostname', 'hash', 'search', 'query', 'pathname', 'path', 'href'];
const plain = (v) => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);
const fields = (u) => Object.fromEntries(FIELDS.map((k) => [k, plain(u[k])]));

const URLS = [
  'http://www.example.com', 'http://www.example.com/', 'HTTP://WWW.EXAMPLE.COM/A/B?C=D#E', 'https://user:pass@host.com:8080/p/a/t/h?query=string#hash',
  'http://user@host', 'http://user:@host', 'http://:pass@host', 'http://a@b@c/', 'http://a@b?@c', 'http://u%40x:p%3Ay@h/',
  'http://[::1]:3000/x', 'http://[2001:db8::1]/', 'http://[fe80::1%25en0]/', 'http://[::1]', 'https://[::ffff:127.0.0.1]:443?x',
  'http://localhost:', 'http://host:abc/', 'http://host:80:90/', 'http://x.com:0/', 'http://x.com:65536',
  '//host/path', '//user@host/p', '/path/only', '/path?x=1', '/path?x=1#h', 'path/relative', 'rel?x', '?q=1', '#frag', '',
  '  http://trim.me/  ', '\thttp://a.b/\n', 'http:\\\\back\\slash\\path?a\\b', 'http://host/a b c', "http://host/'q'", 'http://host/<x>{|}^`',
  'mailto:user@example.com', 'mailto:a@b.c?subject=hi', 'javascript:alert(1)', 'javascript:void(0)//x', 'JavaScript:foo',
  'file:///etc/passwd', 'file://localhost/etc/passwd', 'file:/x/y', 'file:x', 'file://C:/x', 'ftp://ftp.x.org/pub/', 'gopher://g.x/1',
  'ws://socket.io:8080/a', 'wss://x/', 'xmpp:isaacschlueter@jabber.org', 'news:comp.lang', 'urn:isbn:0451450523', 'data:text/plain,hello',
  'git+ssh://git@github.com:user/repo.git', 'git@github.com:user/repo.git', 'svn+ssh://foo/bar', 'dash-test://foo/bar', 'dash-test:foo/bar',
  'http://ex.com/%E4%BD%A0', 'http://例子.测试/', 'http://bücher.de/', 'http://xn--bcher-kva.de/', 'http://ÉXAMPLE.com/',
  'http://a.com/?a=1&a=2&b=', 'http://a.com/p?#', 'http://a.com/?q=a#b?c', 'http://a.com#h?q', 'http://a.com?', 'http://a.com#',
  'http://x/p;params?q', 'http://x/%zz', 'http://www.ex.com/a/../b/./c', 'http://x.com/' + 'a'.repeat(300), 'http://' + 'a'.repeat(260) + '.com/',
  'HTTP://x', 'http:/one-slash', 'http:no-slash', 'http:///three', 'http://x\\y', 'http://x.y.z/?a=b c', 'http://x?a=b#c d',
  'www.example.com', 'www.example.com/path', 'user@host.com', 'user@host.com/p', 'http://atpass:foo%40bar@127.0.0.1/',
  'http://a\r\nb/', 'http://host_name.with_underscore/', 'http://x.com/a\u00a0b', '\ufeffhttp://bom.com/', 'coap://[::1]:5683/x',
  'http://user:pw@[::1]:8000/a?b#c', 's3://bucket/key', 'about:blank', 'chrome-extension://abc/def', 'blob:http://x/uuid',
];

test('url.parse fields match node', () => {
  for (const u of URLS) {
    for (const [pq, sdh] of [[false, false], [true, false], [false, true], [true, true]]) {
      let theirs, ours, theirErr, ourErr;
      try { theirs = nodeUrl.parse(u, pq, sdh); } catch (e) { theirErr = e; }
      try { ours = url.parse(u, pq, sdh); } catch (e) { ourErr = e; }
      if (theirErr) {
        assert.ok(ourErr, `expected throw for ${JSON.stringify(u)} ${pq} ${sdh}`);
        assert.equal(ourErr.code, theirErr.code);
        continue;
      }
      assert.ifError(ourErr);
      assert.deepEqual(fields(ours), fields(theirs), `${JSON.stringify(u)} pq=${pq} sdh=${sdh}`);
      assert.deepEqual(Object.keys(ours), Object.keys(theirs));
      if (pq) assert.equal(Object.getPrototypeOf(ours.query), null);
    }
  }
});

test('url.parse type checks, Url instance passthrough', () => {
  assert.throws(() => url.parse(1), { code: 'ERR_INVALID_ARG_TYPE' });
  const u = url.parse('http://x/');
  assert.ok(u instanceof url.Url);
  assert.equal(url.parse(u), u);
  assert.equal(typeof u.resolve, 'function');
});

test('url.format matches node (objects, strings, WHATWG URL)', () => {
  for (const u of URLS) {
    let theirs;
    try { theirs = nodeUrl.format(u); } catch { continue; }
    assert.equal(url.format(u), theirs, JSON.stringify(u));
    assert.equal(url.parse(u).format(), nodeUrl.parse(u).format());
  }
  const objs = [
    {}, { protocol: 'http', host: 'x.com' }, { protocol: 'http:', hostname: 'x.com', port: 8080, pathname: '/a' },
    { protocol: 'https', hostname: '::1', port: '3000' }, { protocol: 'http', hostname: '[::1]' },
    { protocol: 'mailto', pathname: 'a@b.c' }, { protocol: 'mailto', slashes: true, host: 'x' }, { protocol: 'file', pathname: '/etc' },
    { protocol: 'file:', pathname: 'etc' }, { protocol: 'http', host: 'a', pathname: 'no-slash' }, { protocol: 'http', host: 'a', pathname: '/p#?x' },
    { protocol: 'http', host: 'a', search: 'x=1', hash: 'h' }, { protocol: 'http', host: 'a', query: { a: 1, b: ['x', 'y'] } },
    { protocol: 'http', host: 'a', query: 'string-query-ignored' }, { protocol: 'http', host: 'a', search: '?a#b' },
    { protocol: 'http', auth: 'us er:p@ss', host: 'h' }, { protocol: 'http', auth: 'ü:€', hostname: 'h' }, { host: 'h', pathname: 'p' },
    { slashes: true, host: 'h', pathname: 'p' }, { pathname: '/a b', search: '?c d' }, { protocol: 'ftp', host: 'h', pathname: '' },
    { protocol: 'xmpp', host: 'isaacs@jabber.org' }, { protocol: 'http', hostname: 'h', host: '', port: 1 },
  ];
  for (const o of objs) assert.equal(url.format({ ...o }), nodeUrl.format({ ...o }), JSON.stringify(o));
  const whatwg = ['http://user:pw@example.com:8080/a/b?x=1#frag', 'https://xn--bcher-kva.de/p?q#h', 'mailto:x@y.z', 'file:///etc/x', 'http://[::1]/'];
  const optsList = [undefined, {}, { fragment: false }, { search: false }, { auth: false }, { unicode: true }, { fragment: false, search: false, auth: false, unicode: true }];
  for (const s of whatwg) {
    for (const o of optsList) {
      assert.equal(url.format(new URL(s), o), nodeUrl.format(new URL(s), o), `${s} ${JSON.stringify(o)}`);
    }
  }
  assert.throws(() => url.format(null), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => url.format(5), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('url.resolve matches node', () => {
  const bases = [
    'http://a/b/c/d;p?q', 'http://example.com/', 'http://example.com/one/two/three', 'http://example.com/one/two/', '/one/two/three',
    'one/two', 'mailto:local1@domain1', 'http://u:p@h/a', 'file:///a/b', 'http://x', 'https://x.com/a/b?c=d#e', '', 'a', '//h/p',
    'javascript:x', 'git+ssh://g/r', 'mailto:a@b', 'http://[::1]:80/a/b',
  ];
  const rels = [
    'g:h', 'g', './g', 'g/', '/g', '//g', '?y', 'g?y', '#s', 'g#s', 'g?y#s', ';x', 'g;x', '', '.', './', '..', '../', '../g',
    '../..', '../../', '../../g', '../../../g', '../../../../g', '/./g', '/../g', 'g.', '.g', 'g..', '..g', './../g', './g/.',
    'g/./h', 'g/../h', 'http:g', 'http://other/x', 'https://other', 'mailto:x@y', 'local2@domain2', 'file:x', 'ftp:/x', 'four',
    '/four', '//u2@h2/p', 'x/../../..', '?', '#', 'javascript:alert(1)', 'http://u@h', '../../../../../../x', 'a/b/c/../../d',
  ];
  for (const b of bases) {
    for (const r of rels) {
      assert.equal(url.resolve(b, r), nodeUrl.resolve(b, r), `resolve(${JSON.stringify(b)}, ${JSON.stringify(r)})`);
      const ro = url.resolveObject(b, r);
      const nro = nodeUrl.resolveObject(b, r);
      if (b) assert.deepEqual(fields(ro), fields(nro), `resolveObject(${JSON.stringify(b)}, ${JSON.stringify(r)})`);
    }
  }
  assert.equal(url.resolveObject('', 'x'), 'x');
});

test('fileURLToPath / pathToFileURL', () => {
  const urls = ['file:///etc/passwd', 'file:///a%20b/c', 'file:///%E4%BD%A0', 'file://localhost/x', 'file:///a/b/', 'file:///a%2Fb', 'file:///a%2fb',
    'file://host/x', 'http://x/y', 'file:///%25', 'file:///x?y#z'];
  for (const s of urls) {
    for (const input of [s, new URL(s)]) {
      let theirs, terr, ours, oerr;
      try { theirs = nodeUrl.fileURLToPath(input); } catch (e) { terr = e; }
      try { ours = url.fileURLToPath(input); } catch (e) { oerr = e; }
      if (terr) {
        assert.ok(oerr, s);
        assert.equal(oerr.code, terr.code, s);
        assert.equal(oerr.message, terr.message, s);
      } else {
        assert.equal(ours, theirs, s);
      }
    }
  }
  assert.throws(() => url.fileURLToPath(5), { code: 'ERR_INVALID_ARG_TYPE' });
  if (nodeUrl.fileURLToPathBuffer) {
    for (const s of ['file:///a%20b/%E4%BD%A0', 'file:///%FF%fe', 'file:///x%2Fy', 'file:///%zz']) {
      assert.deepEqual([...url.fileURLToPathBuffer(s)], [...nodeUrl.fileURLToPathBuffer(s)], s);
    }
  }
  const paths = ['/etc/passwd', '/a b/c', '/a/b/', '/', '/x?y#z', '/100%', '/a\\b', '/tab\there', '/new\nline', '/你好', '/a/../b', 'rel/x', '/[x]', '/a;b,c=d&e', '/~user'];
  for (const p of paths) assert.equal(url.pathToFileURL(p).href, nodeUrl.pathToFileURL(p).href, p);
  assert.ok(url.pathToFileURL('/x') instanceof URL);
});

test('urlToHttpOptions / domainToASCII / domainToUnicode', () => {
  const urls = ['http://user:pa%20ss@example.com:8080/a/b?x=1#h', 'https://[::1]:443/', 'http://x.com', 'http://%C3%BC@x.com/'];
  for (const s of urls) {
    const u = new URL(s);
    assert.deepEqual({ ...url.urlToHttpOptions(u) }, { ...nodeUrl.urlToHttpOptions(u) }, s);
  }
  const domains = ['example.com', 'bücher.de', 'xn--bcher-kva.de', 'EXAMPLE.COM', '例子.测试', 'xn--iñvalid.com', '', 'a..b', 'ex ample.com'];
  for (const d of domains) {
    assert.equal(url.domainToASCII(d), nodeUrl.domainToASCII(d), `ascii ${d}`);
    assert.equal(url.domainToUnicode(d), nodeUrl.domainToUnicode(d), `unicode ${d}`);
  }
});

test('API surface', () => {
  for (const k of Object.keys(nodeUrl)) assert.ok(k in url, `missing ${k}`);
  assert.equal(url.URL, globalThis.URL);
  assert.equal(url.URLSearchParams, globalThis.URLSearchParams);
  for (const k of Object.keys(url)) assert.equal(named[k], url[k], k);
  const u = new url.Url();
  assert.deepEqual(Object.keys(u), Object.keys(new nodeUrl.Url()));
});
