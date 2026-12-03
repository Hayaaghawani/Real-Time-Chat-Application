const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 50;
const MAX_TEXT_LENGTH = 500;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

// ---- In-memory state (lost when the server restarts) ----
let guestCounter = 0;
let messageCounter = 0;
const history = [];

const onlineCount = () => io.sockets.sockets.size;
const onlineUsers = () => [...io.sockets.sockets.values()].map((s) => s.data.user);

io.on('connection', (socket) => {
  guestCounter += 1;
  const user = { id: guestCounter, name: `Guest-${guestCounter}` };
  socket.data.user = user; // socket.data is Socket.IO's place for per-connection state

  console.log(`${user.name} connected (online: ${onlineCount()})`);

  // 1) Only this client: who you are + recent history
  socket.emit('welcome', { user, history, onlineCount: onlineCount(), users: onlineUsers() });

  // 2) Everyone (including this client): someone joined
  io.emit('system', {
    text: `${user.name} joined the chat`,
    onlineCount: onlineCount(),
    time: Date.now(),
  });
  io.emit('users', onlineUsers());


  // Second argument is the client's ack callback (absent if the client didn't ask for one)
  socket.on('chat', (text, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};

    if (typeof text !== 'string') return reply({ ok: false, error: 'INVALID_TYPE' });

    const clean = text.trim().slice(0, MAX_TEXT_LENGTH);
    if (!clean) return reply({ ok: false, error: 'EMPTY_MESSAGE' });

    messageCounter += 1;
    const message = {
      id: messageCounter,
      user: socket.data.user, // identity comes from the server, never from the client
      text: clean,
      time: Date.now(),
    };

    history.push(message);
    if (history.length > MAX_HISTORY) history.shift();

    io.emit('chat', message);          // broadcast to everyone, including the sender
    reply({ ok: true, id: message.id }); // confirm to the sender only
  });

  socket.on('disconnect', (reason) => {
    console.log(`${user.name} disconnected (${reason}, online: ${onlineCount()})`);
    io.emit('system', {
      text: `${user.name} left the chat`,
      onlineCount: onlineCount(),
      time: Date.now(),
    });
    io.emit('users', onlineUsers());
  });
});

server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));