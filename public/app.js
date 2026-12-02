const messagesEl = document.getElementById('messages');
const form       = document.getElementById('form');
const input      = document.getElementById('input');
const sendBtn    = document.getElementById('send');
const statusEl   = document.getElementById('status');
const whoamiEl   = document.getElementById('whoami');
const onlineEl   = document.getElementById('online');

let socket = null;
let me = null;          // set by the server's "welcome" message
let retryDelay = 1000;  // grows on each failed reconnect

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

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${protocol}://${location.host}`);
  setStatus('connecting');

  socket.addEventListener('open', () => {
    console.log('[ws] open');
    retryDelay = 1000; // reset backoff
    setStatus('online');
  });

  socket.addEventListener('message', (event) => {
    const data = JSON.parse(event.data);

    switch (data.type) {
      case 'welcome':
        me = data.user;
        whoamiEl.textContent = me.name;
        onlineEl.textContent = data.onlineCount;
        messagesEl.innerHTML = '';          // clear to avoid duplicates after reconnect
        data.history.forEach(addChatMessage);
        break;
      case 'chat':
        addChatMessage(data);
        break;
      case 'system':
        onlineEl.textContent = data.onlineCount;
        addSystemMessage(data.text);
        break;
    }
  });

  socket.addEventListener('close', () => {
    console.log(`[ws] closed, retrying in ${retryDelay}ms`);
    setStatus('offline');
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  });

  socket.addEventListener('error', () => {
    socket.close(); // triggers the 'close' handler → reconnect
  });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || socket.readyState !== WebSocket.OPEN) return;

  socket.send(JSON.stringify({ type: 'chat', text }));
  input.value = ''; // the message will appear when the server echoes it back
});

connect();