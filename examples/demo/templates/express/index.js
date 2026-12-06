const express = require('express');
const os = require('os');

const app = express();
let hits = 0;

app.get('/', (req, res) => {
  hits++;
  res.send(`<!doctype html>
<style>body{font:16px system-ui;margin:3rem;color:#222}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>Hello from Express 👋</h1>
<p>This server runs <b>inside your browser</b> on OpenWebContainer.</p>
<p>Node <code>${process.version}</code> on <code>${os.platform()}/${os.arch()}</code> · visits: <b>${hits}</b></p>
<p><a href="/api/time">/api/time</a> · edit <code>index.js</code>, save, then run <code>npm start</code> again.</p>`);
});

app.get('/api/time', (req, res) => res.json({ now: new Date().toISOString(), uptime: process.uptime() }));

app.listen(3000, () => console.log('Express listening on http://localhost:3000'));
