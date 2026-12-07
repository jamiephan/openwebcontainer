process.on('message', (m) => {
  if (m.done) {
    process.send({ gotDate: m.at instanceof Date && m.at.getTime(), gotSet: m.ids instanceof Set && [...m.ids] });
    return;
  }
  process.send({ echo: m });
});
