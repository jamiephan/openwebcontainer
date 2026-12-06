const net = require('net'), fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'u-'));
const p = path.join(dir, 's.sock');
const out = [];
const srv = net.createServer((c) => { c.on('data', (d) => c.end('echo:' + d)); });
srv.listen(p, () => {
  out.push('address is path ' + (srv.address() === p), 'exists ' + fs.existsSync(p));
  const s2 = net.createServer(); s2.on('error', (e) => out.push('second listen ' + e.code)); s2.listen(p);
  const c = net.connect(p, () => c.write('hi'));
  let got = '';
  c.on('data', (d) => (got += d));
  c.on('end', () => {
    out.push('client got ' + got, 'remoteAddress ' + c.remoteAddress);
    net.connect(path.join(dir, 'missing.sock')).on('error', (e) => {
      out.push('missing ' + e.code);
      srv.close(() => {
        out.push('exists after close ' + fs.existsSync(p));
        const hp = path.join(dir, 'h.sock');
        const hs = http.createServer((q, r) => r.end('http over unix ' + q.url)).listen(hp, () => {
          http.get({ socketPath: hp, path: '/x' }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => { out.push(b); hs.close(); console.log(out.join('\n')); }); });
        });
      });
    });
  });
});
