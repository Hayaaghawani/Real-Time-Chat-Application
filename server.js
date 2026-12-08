const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_TEXT_LENGTH = 500;
const TOKEN_SECRET = process.env.GUEST_SECRET || 'dev-guest-secret-change-in-production';
const TOKEN_TTL_MS = Number(process.env.GUEST_TOKEN_TTL_MS) || 7 * 24 * 60 * 60 * 1000;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

// ---- In-memory state (the server stores message statuses only, not message text) ----
let messageCounter = 0;
const messageStatuses = new Map(); // messageId -> { senderId, recipientId, status }
const STATUS_ORDER = { sent: 1, delivered: 2, seen: 3 };

// ---- Helpers ----
const room = (userId) => `user:${userId}`;
const isValidUserId = (id) => typeof id === 'string' && UUID_V4_RE.test(id);

const onlineUsers = () => {
  const byId = new Map();
  for (const s of io.sockets.sockets.values()) {
    if (s.data.user) byId.set(s.data.user.id, s.data.user);
  }
  return [...byId.values()];
};

function createGuestIdentity() {
  const id = crypto.randomUUID();
  return { id, name: `Guest-${id.slice(0, 4).toUpperCase()}` };
}

function signGuestToken(user, ttlMs = TOKEN_TTL_MS) {
  const payload = { id: user.id, name: user.name, exp: Date.now() + ttlMs };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyGuestToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!isValidUserId(payload.id) || typeof payload.name !== 'string' || !payload.name) return null;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
    return { id: payload.id, name: payload.name };
  } catch {
    return null;
  }
}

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

// Verify existing guest token on every connection, or issue a new identity + token
io.use((socket, next) => {
  const rawToken = socket.handshake.auth && socket.handshake.auth.token;
  const verified = verifyGuestToken(rawToken);

  if (verified) {
    socket.data.user = verified;
    socket.data.token = rawToken;
  } else {
    const freshUser = createGuestIdentity();
    socket.data.user = freshUser;
    socket.data.token = signGuestToken(freshUser);
  }
  next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  socket.join(room(user.id)); // personal room: "send to user <id>" = "emit to room user:<id>"
  let typingTo = null;

  function forwardTyping(event, payload) {
    if (!payload || !isValidUserId(payload.to) || payload.to === user.id) return;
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
  // Only this client: who you are, who is online, and the signed guest token
  socket.emit('welcome', { user, users: onlineUsers(), token: socket.data.token });
  // Everyone (including this client): the list changed
  io.emit('users', onlineUsers());

  socket.on('private', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};

    // 1) Shape check: never trust the client
    if (!payload || typeof payload.text !== 'string' || !isValidUserId(payload.to)) {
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
    const stillOnline = onlineUsers().some((u) => u.id === user.id);
    if (!stillOnline) {
      for (const [id, record] of messageStatuses) {
        if (record.senderId === user.id || record.recipientId === user.id) {
          messageStatuses.delete(id);
        }
      }
    }
    console.log(`${user.name} disconnected (${reason}, online: ${onlineUsers().length})`);
    io.emit('users', onlineUsers()); // the socket is already removed at this point
  });
});

server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));