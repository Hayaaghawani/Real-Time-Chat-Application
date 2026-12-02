const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 50;
const MAX_TEXT_LENGTH = 500;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---- In-memory state (lost when the server restarts) ----
let guestCounter = 0;
let messageCounter = 0;
const history = [];

// ---- Helpers ----
function send(socket, payload) {
  // Only write if the connection is still OPEN
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcast(payload) {
  wss.clients.forEach((client) => send(client, payload));
}

function onlineCount() {
  let n = 0;
  wss.clients.forEach((c) => { if (c.readyState === WebSocket.OPEN) n++; });
  return n;
}

// ---- WebSocket events ----
wss.on('connection', (socket) => {
  guestCounter += 1;
  const user = { id: guestCounter, name: `Guest-${guestCounter}` };
  socket.user = user; // attach identity to this connection

  console.log(`${user.name} connected (online: ${onlineCount()})`);

  // 1) Tell the new client who it is + give it recent history
  send(socket, { type: 'welcome', user, history, onlineCount: onlineCount() });

  // 2) Tell everyone someone joined
  broadcast({
    type: 'system',
    text: `${user.name} joined the chat`,
    onlineCount: onlineCount(),
    time: Date.now(),
  });

  socket.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return; // ignore malformed JSON
    }

    if (data.type !== 'chat' || typeof data.text !== 'string') return;

    const text = data.text.trim().slice(0, MAX_TEXT_LENGTH);
    if (!text) return;

    messageCounter += 1;
    const message = {
      type: 'chat',
      id: messageCounter,
      user: socket.user,
      text,
      time: Date.now(),
    };

    history.push(message);
    if (history.length > MAX_HISTORY) history.shift();

    // Server is the single source of truth: everyone (including sender) gets it
    broadcast(message);
  });

  socket.on('close', () => {
    console.log(`${user.name} disconnected (online: ${onlineCount()})`);
    broadcast({
      type: 'system',
      text: `${user.name} left the chat`,
      onlineCount: onlineCount(),
      time: Date.now(),
    });
  });

  socket.on('error', (err) => console.error('Socket error:', err.message));
});

server.listen(PORT, () => {
  console.log(`Chat server running at http://localhost:${PORT}`);
});