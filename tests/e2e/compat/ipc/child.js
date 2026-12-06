const out = [];
out.push(`child: connected=${process.connected} send=${typeof process.send} env.NODE_CHANNEL_FD=${process.env.NODE_CHANNEL_FD} argv=${process.argv.slice(2)} X=${process.env.X}`);
process.on('message', (m) => {
  out.push('child got ' + JSON.stringify(m));
  if (m.n === 1) process.send({ n: 2, back: true });
  if (m.n === 3) process.send({ n: 4, out });
});
process.on('disconnect', () => { /* exits once the channel closes and nothing else is pending */ });
