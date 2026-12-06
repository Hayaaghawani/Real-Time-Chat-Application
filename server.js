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

// ---- In-memory state (the server stores message statuses only, not message text) ----
let guestCounter = 0;
let messageCounter = 0;
const messageStatuses = new Map(); // messageId -> { senderId, recipientId, status }
const STATUS_ORDER = { sent: 1, delivered: 2, seen: 3 };

// ---- Helpers ----
const room = (userId) => `user:${userId}`;
const onlineUsers = () => [...io.sockets.sockets.values()].map((s) => s.data.user); // the three dots spread operator converts the iterator to an array, then we map to the user object

function updateMessageStatuses(actorId, messageIds, nextStatus) {
  const bySender = new Map();

  for (const id of messageIds) {
    if (!Number.isInteger(id)) continue;
    const record = messageStatuses.get(id);
    if (!record || record.recipientId !== actorId) continue;
    if (STATUS_ORDER[nextStatus] <= STATUS_ORDER[record.status]) continue;

    record.status = nextStatus;
    if (!bySender.has(record.senderId)) bySender.set(record.senderId, []);
    bySender.get(record.senderId).push(id);

    // Terminal state: remove so the Map cannot grow unboundedly or repeat 'seen'
    if (nextStatus === 'seen') messageStatuses.delete(id);
  }

  for (const [senderId, ids] of bySender) {
    io.to(room(senderId)).emit('message:status', { messageIds: ids, status: nextStatus });
  }
}

io.on('connection', (socket) => {
  guestCounter += 1;
  const user = { id: guestCounter, name: `Guest-${guestCounter}` };
  socket.data.user = user;
  socket.join(room(user.id)); // personal room: "send to user 3" = "emit to room user:3"
  let typingTo = null;

  function forwardTyping(event, payload) {
    if (!payload || !Number.isInteger(payload.to) || payload.to === user.id) return;
    if (!onlineUsers().some((u) => u.id === payload.to)) return;

    if (event === 'typing:start') {
      if (typingTo !== null && typingTo !== payload.to) {
        io.to(room(typingTo)).emit('typing:stop', { from: user });
      }
      typingTo = payload.to;
    } else if (typingTo === payload.to) {
      typingTo = null;
    }

    io.to(room(payload.to)).emit(event, { from: user });
  }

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

    // 4) Track initial status and deliver to both rooms.
    messageStatuses.set(message.id, {
      senderId: user.id,
      recipientId: recipient.id,
      status: 'sent',
    });
    io.to(room(recipient.id)).to(room(user.id)).emit('private', message);
    reply({ ok: true, id: message.id });
  });

  socket.on('message:delivered', (payload) => {
    if (!payload || !Number.isInteger(payload.messageId)) return;
    updateMessageStatuses(user.id, [payload.messageId], 'delivered');
  });

  socket.on('message:seen', (payload) => {
    if (!payload || !Array.isArray(payload.messageIds) || payload.messageIds.length === 0) return;
    updateMessageStatuses(user.id, payload.messageIds, 'seen');
  });

  socket.on('typing:start', (payload) => forwardTyping('typing:start', payload));
  socket.on('typing:stop', (payload) => forwardTyping('typing:stop', payload));

  socket.on('disconnect', (reason) => {
    if (typingTo !== null) {
      io.to(room(typingTo)).emit('typing:stop', { from: user });
      typingTo = null;
    }
    for (const [id, record] of messageStatuses) {
      if (record.senderId === user.id || record.recipientId === user.id) {
        messageStatuses.delete(id);
      }
    }
    console.log(`${user.name} disconnected (${reason}, online: ${onlineUsers().length})`);
    io.emit('users', onlineUsers()); // the socket is already removed at this point
  });
});

server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));