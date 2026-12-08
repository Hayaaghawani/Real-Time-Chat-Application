const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { createDatabase } = require('./db');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'chat.db');
const MAX_TEXT_LENGTH = 500;
const TOKEN_SECRET = process.env.GUEST_SECRET || 'dev-guest-secret-change-in-production';
const TOKEN_TTL_MS = Number(process.env.GUEST_TOKEN_TTL_MS) || 7 * 24 * 60 * 60 * 1000; //this means 7 days
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);
const db = createDatabase(DB_PATH);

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

function buildUserListFor(userId) {
  const byId = new Map();
  for (const u of onlineUsers()) {
    byId.set(u.id, { id: u.id, name: u.name, online: true });
  }

  let knownPeers = [];
  try {
    knownPeers = db.getKnownPeers(userId);
  } catch (err) {
    console.error(`Failed to load known peers for ${userId}:`, err.message);
  }

  for (const peer of knownPeers) {
    if (!byId.has(peer.id)) {
      byId.set(peer.id, { id: peer.id, name: peer.name, online: false });
    }
  }

  return [...byId.values()];
}

function broadcastUserLists() {
  for (const s of io.sockets.sockets.values()) {
    if (s.data.user) {
      s.emit('users', buildUserListFor(s.data.user.id));
    }
  }
}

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
  let bySender;
  try {
    bySender = db.advanceMessageStatuses(actorId, messageIds, nextStatus);
  } catch (err) {
    console.error(`Failed to update message status (${nextStatus}):`, err.message);
    return;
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

  let unread = {};
  let pending = [];
  try {
    db.upsertUser(user);
    unread = db.getUnreadCountsForRecipient(user.id);
    pending = db.getPendingMessagesForRecipient(user.id);
  } catch (err) {
    console.error(`DB initialization failed for ${user.name}:`, err.message);
  }

  console.log(`${user.name} connected (online: ${onlineUsers().length})`);
  // Only this client: who you are, online + offline known peers, signed token, and unread counts
  socket.emit('welcome', { user, users: buildUserListFor(user.id), token: socket.data.token, unread });
  // Deliver any messages saved while this recipient was offline
  for (const msg of pending) {
    socket.emit('private', { ...msg, replay: true });
  }
  // Everyone: the list changed (tailored per user so each sees their own offline peers)
  broadcastUserLists();

  socket.on('private', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};

    // 1) Shape check: never trust the client
    if (!payload || typeof payload.text !== 'string' || !isValidUserId(payload.to)) {
      return reply({ ok: false, error: 'INVALID_PAYLOAD' });
    }
    let clientMessageId = null;
    if (payload.clientMessageId !== undefined && payload.clientMessageId !== null) {
      if (typeof payload.clientMessageId !== 'string' || !payload.clientMessageId || payload.clientMessageId.length > 100) {
        return reply({ ok: false, error: 'INVALID_PAYLOAD' });
      }
      clientMessageId = payload.clientMessageId;
    }

    // 2) Content and recipient checks
    const text = payload.text.trim().slice(0, MAX_TEXT_LENGTH);
    if (!text) return reply({ ok: false, error: 'EMPTY_MESSAGE' });
    if (payload.to === user.id) return reply({ ok: false, error: 'SELF_MESSAGE' });

    let recipient = onlineUsers().find((u) => u.id === payload.to);
    const wasOnline = Boolean(recipient);
    if (!recipient) {
      try {
        recipient = db.getUserById(payload.to);
      } catch (err) {
        console.error('Failed to look up recipient:', err.message);
        return reply({ ok: false, error: 'DB_ERROR' });
      }
    }
    if (!recipient) return reply({ ok: false, error: 'USER_NOT_FOUND' });

    // 3) Save to SQLite BEFORE broadcasting. If DB fails, nobody sees a phantom message.
    let saved;
    try {
      saved = db.saveMessage({
        sender: socket.data.user,
        recipient,
        text,
        clientMessageId,
      });
    } catch (err) {
      console.error('Failed to save private message:', err.message);
      return reply({ ok: false, error: 'DB_ERROR' });
    }

    // 4) Broadcast only for newly inserted messages; duplicates return existing id.
    if (saved.inserted) {
      if (wasOnline) {
        io.to(room(recipient.id)).to(room(user.id)).emit('private', saved.message);
      } else {
        io.to(room(user.id)).emit('private', saved.message);
      }
      return reply({ ok: true, id: saved.message.id });
    }
    return reply({ ok: true, id: saved.message.id, duplicate: true });
  });

  socket.on('conversation:history', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!payload || !isValidUserId(payload.peerId) || payload.peerId === user.id) {
      return reply({ ok: false, error: 'INVALID_PAYLOAD' });
    }
    if (payload.beforeId !== undefined && payload.beforeId !== null
        && (!Number.isInteger(payload.beforeId) || payload.beforeId <= 0)) {
      return reply({ ok: false, error: 'INVALID_PAYLOAD' });
    }

    try {
      const result = db.getConversationHistory(user.id, payload.peerId, {
        beforeId: payload.beforeId ?? null,
        limit: payload.limit,
      });
      return reply({ ok: true, ...result });
    } catch (err) {
      console.error('Failed to load conversation history:', err.message);
      return reply({ ok: false, error: 'DB_ERROR' });
    }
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
    console.log(`${user.name} disconnected (${reason}, online: ${onlineUsers().length})`);
    broadcastUserLists(); // the socket is already removed at this point
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Chat server running at http://localhost:${PORT}`));
}

module.exports = { app, server, io, db };