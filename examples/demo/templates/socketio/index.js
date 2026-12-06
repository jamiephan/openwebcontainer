const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');

const app = express();
const server = createServer(app);
const io = new Server(server);

app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));

io.on('connection', (socket) => {
  socket.emit('hello', socket.id);
  socket.on('chat', (msg) => io.emit('chat', `${socket.id.slice(0, 4)}: ${msg}`));
});

server.listen(3000, () => console.log('Socket.IO chat on http://localhost:3000 — open it in two tabs'));
