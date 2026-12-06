const { fork, spawn } = require('child_process');
const c = fork(__dirname + '/child.js', ['a1'], { env: { ...process.env, X: '1' } });
const log = [];
c.send({ hello: 'child', n: 1 });               // before the child has started
c.on('message', (m) => {
  log.push('parent got ' + JSON.stringify(m));
  if (m.n === 2) c.send({ n: 3, nested: { arr: [1, 'two', null], undef: undefined } });
  if (m.n === 4) c.disconnect();
});
c.on('disconnect', () => log.push('parent: disconnect, connected=' + c.connected));
c.on('exit', (code, sig) => {
  log.push(`parent: child exit ${code} ${sig}`);
  let threw = '';
  try { require('child_process').fork(__dirname + '/child.js', [], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { threw = e.code; }
  log.push('stdio without ipc -> ' + threw);
  log.push('spawn ipc: ' + typeof spawn('node', ['-e', '0'], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }).send);
  console.log(log.join('\n'));
});
