// cluster.fork(): the worker reports in, the primary relays a message back, the worker exits.
const cluster = require('cluster');
if (cluster.isPrimary) {
  const w = cluster.fork({ FOO: 'bar' });
  cluster.on('fork', (w) => console.log('fork', w.id));
  cluster.on('online', (w) => console.log('online', w.id, w.state));
  cluster.on('message', (w, m) => { console.log('primary got', w.id, m); if (m === 'hi') w.send('kill'); });
  cluster.on('exit', (w, c, s) => console.log('exit', w.id, c, s, w.state, Object.keys(cluster.workers)));
} else {
  console.log('worker', cluster.worker.id, process.env.FOO, process.env.NODE_UNIQUE_ID, cluster.isWorker, typeof cluster.fork);
  process.send('hi');
  process.on('message', (m) => { console.log('worker got', m); process.exit(3); });
}
