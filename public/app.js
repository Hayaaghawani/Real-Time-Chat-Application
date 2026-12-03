const messagesEl = document.getElementById('messages');
const form       = document.getElementById('form');
const input      = document.getElementById('input');
const sendBtn    = document.getElementById('send');
const statusEl   = document.getElementById('status');
const whoamiEl   = document.getElementById('whoami');
const usersEl    = document.getElementById('users');
const noUsersEl  = document.getElementById('no-users');
const peerNameEl = document.getElementById('peer-name');

const socket = io();

// ---- Client-side state ----
let me = null;                      // set by "welcome"
let users = [];                     // online users, pushed by the server
let selectedId = null;              // who we are chatting with
let selectedName = '';
const conversations = new Map();    // peerId -> array of items (messages or system notes)
const unread = new Map();           // peerId -> number

// ---- Rendering ----
function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addItem(item) {
  const el = document.createElement('div');

  if (item.system) {
    el.className = 'system';
    el.textContent = item.text;
  } else {
    const mine = me && item.from.id === me.id;
    el.className = `msg ${mine ? 'mine' : 'theirs'}`;

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${mine ? 'You' : item.from.name} · ${formatTime(item.time)}`;

    const body = document.createElement('div');
    body.textContent = item.text; // textContent (not innerHTML) prevents XSS

    el.append(meta, body);
  }

  messagesEl.appendChild(el);
  scrollToBottom();
}

function renderConversation() {
  messagesEl.innerHTML = '';
  (conversations.get(selectedId) || []).forEach(addItem);
}

function renderUsers() {
  usersEl.innerHTML = '';
  const others = users.filter((u) => !me || u.id !== me.id);
  noUsersEl.hidden = others.length > 0;

  others.forEach((u) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'user' + (u.id === selectedId ? ' active' : '');

    const name = document.createElement('span');
    name.textContent = u.name;
    btn.appendChild(name);

    const count = unread.get(u.id);
    if (count) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = count;
      btn.appendChild(badge);
    }

    btn.addEventListener('click', () => selectUser(u));
    li.appendChild(btn);
    usersEl.appendChild(li);
  });
}

// The input is usable only when connected AND the selected user is still online
function updateComposer() {
  const peerOnline = users.some((u) => u.id === selectedId);
  const enabled = socket.connected && selectedId !== null && peerOnline;
  input.disabled = !enabled;
  sendBtn.disabled = !enabled;

  if (!socket.connected) input.placeholder = 'Disconnected…';
  else if (selectedId === null) input.placeholder = 'Select a user first…';
  else if (!peerOnline) input.placeholder = `${selectedName} is offline`;
  else input.placeholder = `Message ${selectedName}…`;
}

function setStatus(state) {
  statusEl.textContent = state;
  statusEl.className = `status ${state}`;
  updateComposer();
}

// ---- State changes ----
function selectUser(u) {
  selectedId = u.id;
  selectedName = u.name;
  unread.delete(u.id);
  peerNameEl.textContent = `Chat with ${u.name}`;
  renderUsers();
  renderConversation();
  updateComposer();
  if (!input.disabled) input.focus();
}

// Store an item in a conversation; draw it only if that conversation is open
function pushToConversation(peerId, item) {
  if (!conversations.has(peerId)) conversations.set(peerId, []);
  conversations.get(peerId).push(item);
  if (peerId === selectedId) addItem(item);
}

// ---- Connection lifecycle (Socket.IO handles retrying) ----
setStatus('connecting');

socket.on('connect', () => {
  console.log('[io] connected', socket.id, 'via', socket.io.engine.transport.name);
  setStatus('online');
});

socket.on('disconnect', (reason) => {
  console.log('[io] disconnected:', reason);
  users = [];
  renderUsers();
  setStatus('offline');
  if (reason === 'io server disconnect') socket.connect();
});

socket.on('connect_error', (err) => {
  console.log('[io] connect_error:', err.message);
  setStatus('offline');
});

socket.io.on('reconnect_attempt', (n) => console.log(`[io] reconnect attempt #${n}`));

// ---- Application events ----
socket.on('welcome', ({ user, users: list }) => {
  me = user;
  users = list;
  // A new connection is a new identity, so conversations of the old one are gone
  conversations.clear();
  unread.clear();
  selectedId = null;
  selectedName = '';
  whoamiEl.textContent = me.name;
  peerNameEl.textContent = 'Select a user to start chatting';
  renderUsers();
  renderConversation();
  updateComposer();
});

socket.on('users', (list) => {
  const before = users;
  users = list;

  // Who disappeared? Leave a note in their conversation (if we had one)
  before
    .filter((u) => me && u.id !== me.id && !list.some((x) => x.id === u.id))
    .forEach((gone) => {
      if (conversations.has(gone.id)) {
        pushToConversation(gone.id, { system: true, text: `${gone.name} went offline` });
      }
    });

  renderUsers();
  updateComposer();
});

socket.on('private', (msg) => {
  const peer = msg.from.id === me.id ? msg.to : msg.from;
  pushToConversation(peer.id, msg);

  // Incoming message from someone we're not looking at
  if (msg.from.id !== me.id && peer.id !== selectedId) {
    unread.set(peer.id, (unread.get(peer.id) || 0) + 1);
    renderUsers();
  }
});

// ---- Sending ----
form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  const to = selectedId;
  if (!text || to === null || !socket.connected) return;

  socket.timeout(5000).emit('private', { to, text }, (err, res) => {
    if (err) return pushToConversation(to, { system: true, text: 'Message may not have been delivered (timeout)' });
    if (!res.ok) pushToConversation(to, { system: true, text: `Message rejected: ${res.error}` });
  });
  input.value = ''; // the message appears when the server delivers it back
});