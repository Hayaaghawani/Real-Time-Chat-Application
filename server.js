const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// One HTTP server shared by Express (pages) and ws (WebSocket upgrades)
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (socket) => {
  console.log(`Client connected. Total: ${wss.clients.size}`);

  socket.on('message', (data) => {
    console.log('Received:', data.toString());
  });

  socket.on('close', () => {
    console.log(`Client disconnected. Total: ${wss.clients.size}`);
  });
});

server.listen(PORT, () => {
  console.log(`Chat server running at http://localhost:${PORT}`);
});