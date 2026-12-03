const messagesEl = document.getElementById('messages');
const form       = document.getElementById('form');
const input      = document.getElementById('input');
const sendBtn    = document.getElementById('send');
const statusEl   = document.getElementById('status');
const whoamiEl   = document.getElementById('whoami');
const onlineEl   = document.getElementById('online');

let me = null; // set by the server's "welcome" event

// Connects to the page's own origin and reconnects automatically
const socket = io();

function setStatus(state) {
  statusEl.textContent = state;
  statusEl.className = `status ${state}`;
  const connected = state === 'online';
  input.disabled = !connected;
  sendBtn.disabled = !connected;
  if (connected) input.focus();
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addChatMessage(msg) {
  const el = document.createElement('div');
  el.className = `msg ${me && msg.user.id === me.id ? 'mine' : 'theirs'}`;

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${msg.user.name} · ${formatTime(msg.time)}`;

  const body = document.createElement('div');
  body.textContent = msg.text; // textContent (not innerHTML) prevents XSS

  el.append(meta, body);
  messagesEl.appendChild(el);
  scrollToBottom();
}

function addSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'system';
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToBottom();
}

// ---- Connection lifecycle (Socket.IO handles the retrying) ----
setStatus('connecting');

socket.on('connect', () => {
  console.log('[io] connected', socket.id, 'via', socket.io.engine.transport.name);
  socket.io.engine.once('upgrade', (t) => console.log('[io] upgraded to', t.name));
  setStatus('online');
});

socket.on('disconnect', (reason) => {
  console.log('[io] disconnected:', reason);
  setStatus('offline');
  // If the SERVER kicked us out deliberately, Socket.IO will not retry on its own
  if (reason === 'io server disconnect') socket.connect();
});

socket.on('connect_error', (err) => {
  console.log('[io] connect_error:', err.message);
  setStatus('offline');
});

socket.io.on('reconnect_attempt', (n) => console.log(`[io] reconnect attempt #${n}`));

// ---- Application events (one handler per event, no switch) ----
socket.on('welcome', ({ user, history, onlineCount }) => {
  me = user;
  whoamiEl.textContent = me.name;
  onlineEl.textContent = onlineCount;
  messagesEl.innerHTML = ''; // clear to avoid duplicates after reconnect
  history.forEach(addChatMessage);
});

socket.on('chat', addChatMessage);

socket.on('system', ({ text, onlineCount }) => {
  onlineEl.textContent = onlineCount;
  addSystemMessage(text);
});

// ---- Sending ----
form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || !socket.connected) return;

  // err = server didn't acknowledge within 5 s; res = the server's ack payload
  socket.timeout(5000).emit('chat', text, (err, res) => {
    if (err) return addSystemMessage('Message may not have been delivered (timeout)');
    if (!res.ok) addSystemMessage(`Message rejected: ${res.error}`);
  });
  input.value = ''; // the message itself appears when the server broadcasts it back
});