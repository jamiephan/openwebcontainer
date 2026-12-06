const http = require('http');
const fs = require('fs');
const p = (o) => (o === null ? 'null' : Object.getPrototypeOf(o) === null ? 'null-proto' : Object.getPrototypeOf(o) === Object.prototype ? 'Object' : Object.getPrototypeOf(o) === Array.prototype ? 'Array' : 'other');
const srv = http.createServer((req, res) => {
  const out = [];
  out.push('req.headers ' + p(req.headers), 'req.rawHeaders ' + p(req.rawHeaders), 'req.headersDistinct ' + p(req.headersDistinct), 'req.trailers ' + p(req.trailers), 'req.rawTrailers ' + p(req.rawTrailers));
  res.setHeader('x-a', '1');
  out.push('res.getHeaders ' + p(res.getHeaders()), 'res.getHeaderNames ' + p(res.getHeaderNames()), 'res.getRawHeaderNames ' + p(res.getRawHeaderNames()));
  res.end(out.join('\n'));
});
srv.listen(0, () => {
  const r = http.get({ port: srv.address().port, headers: { 'X-Test': 'v' } }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => {
      console.log(b);
      console.log('client res.headers ' + p(res.headers), 'client rawHeaders ' + p(res.rawHeaders), 'req.getHeaders ' + p(r.getHeaders()));
      console.log('WriteStream callable', (() => { try { fs.WriteStream.call(Object.create(fs.WriteStream.prototype), __dirname + '/x.txt'); return 'yes'; } catch (e) { return e.message; } })());
      console.log('ReadStream callable', (() => { try { fs.ReadStream.call(Object.create(fs.ReadStream.prototype), __filename); return 'yes'; } catch (e) { return e.message; } })());
      console.log('no new', typeof fs.WriteStream(__dirname + '/y.txt').write);
      srv.close();
    });
  });
});
