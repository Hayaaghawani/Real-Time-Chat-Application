const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_TEXT_LENGTH = 500;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

// ---- In-memory state (the server stores NO messages in private chat) ----
let guestCounter = 0;
let messageCounter = 0;

// ---- Helpers ----
const room = (userId) => `user:${userId}`;
const onlineUsers = () => [...io.sockets.sockets.values()].map((s) => s.data.user);

io.on('connection', (socket) => {
  guestCounter += 1;
  const user = { id: guestCounter, name: `Guest-${guestCounter}` };
  socket.data.user = user;
  socket.join(room(user.id)); // personal room: "send to user 3" = "emit to room user:3"

  console.log(`${user.name} connected (online: ${onlineUsers().length})`);

  // Only this client: who you are + who is online
  socket.emit('welcome', { user, users: onlineUsers() });
  // Everyone (including this client): the list changed
  io.emit('users', onlineUsers());

  socket.on('private', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};

    // 1) Shape check: never trust the client
    if (!payload || typeof payload.text !== 'string' || !Number.isInteger(payload.to)) {
      return reply({ ok: false, error: 'INVALID_PAYLOAD' });
    }

    // 2) Content and recipient checks
    const text = payload.text.trim().slice(0, MAX_TEXT_LENGTH);
    if (!text) return reply({ ok: false, error: 'EMPTY_MESSAGE' });
    if (payload.to === user.id) return reply({ ok: false, error: 'SELF_MESSAGE' });

    const recipient = onlineUsers().find((u) => u.id === payload.to);
    if (!recipient) return reply({ ok: false, error: 'USER_OFFLINE' });

    // 3) Build the official message. "from" comes from the server, never the client.
    messageCounter += 1;
    const message = {
      id: messageCounter,
      from: socket.data.user,
      to: recipient,
      text,
      time: Date.now(),
    };

    // 4) Deliver to exactly two rooms. Chaining .to() is a union, so no duplicates.
    io.to(room(recipient.id)).to(room(user.id)).emit('private', message);
    reply({ ok: true, id: message.id });
  });

  socket.on('disconnect', (reason) => {
    console.log(`${user.name} disconnected (${reason}, online: ${onlineUsers().length})`);
    io.emit('users', onlineUsers()); // the socket is already removed at this point
  });
});

server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));