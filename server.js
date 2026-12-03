const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server); // serves its own client at /socket.io/socket.io.js

io.on('connection', (socket) => {
  console.log(`connected: ${socket.id} via ${socket.conn.transport.name} (total: ${io.engine.clientsCount})`);

  socket.on('hello', (msg) => console.log('hello event:', msg));

  socket.on('disconnect', (reason) => {
    console.log(`disconnected: ${socket.id} (${reason})`);
  });
});

server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));