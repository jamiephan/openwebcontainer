// Mounted into the container as server.js: an HTTP server that serves the chat page, plus a
// WebSocket server (the `ws` package) on the same port that broadcasts every message.
const http = require('node:http');
const fs = require('node:fs');
const { WebSocketServer } = require('ws');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync('chat.html'));
});

const wss = new WebSocketServer({ server });
let nextId = 1;
wss.on('connection', (socket) => {
  const name = `guest-${nextId++}`;
  const broadcast = (msg) => {
    for (const client of wss.clients) if (client.readyState === client.OPEN) client.send(JSON.stringify(msg));
  };
  socket.send(JSON.stringify({ type: 'welcome', name, online: wss.clients.size }));
  broadcast({ type: 'join', name, online: wss.clients.size });
  socket.on('message', (data) => broadcast({ type: 'message', name, text: String(data).slice(0, 500) }));
  socket.on('close', () => broadcast({ type: 'leave', name, online: wss.clients.size }));
});

server.listen(3000, () => console.log('chat server on :3000'));
