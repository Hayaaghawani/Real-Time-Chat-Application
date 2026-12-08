const messagesEl = document.getElementById('messages');
const form       = document.getElementById('form');
const input      = document.getElementById('input');
const sendBtn    = document.getElementById('send');
const statusEl   = document.getElementById('status');
const whoamiEl   = document.getElementById('whoami');
const usersEl    = document.getElementById('users');
const noUsersEl  = document.getElementById('no-users');
const peerNameEl   = document.getElementById('peer-name');
const loadOlderBtn = document.getElementById('load-older');
const typingEl     = document.getElementById('typing');

const TOKEN_KEY = 'chat_guest_token';

function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setStoredToken(token) {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Ignore storage quota/privacy-mode errors; identity will stay in memory for this tab
  }
}

// Pass the stored token on every handshake, including automatic reconnects
const socket = io({
  auth: (cb) => cb({ token: getStoredToken() }),
});

// ---- Client-side state ----
let me = null;                      // set by "welcome"
let users = [];                     // online users, pushed by the server
let selectedId = null;              // who we are chatting with
let selectedName = '';
const conversations = new Map();    // peerId -> temporary UI cache of items
const conversationMeta = new Map(); // peerId -> { loaded, hasMore, loading }
const unread = new Map();           // peerId -> number
const HISTORY_PAGE_SIZE = 20;
const pendingStatuses = new Map();  // messageId -> status (if ack/status arrives before echo)
const typingPeers = new Map();      // peerId -> peerName currently typing to us
let typingTargetId = null;          // peerId we last emitted typing:start to
let typingTimer = null;             // 2s inactivity timeout
const TYPING_TIMEOUT_MS = 2000;
const STATUS_RANK = { sent: 1, delivered: 2, seen: 3 };
const STATUS_LABEL = { sent: '✓ Sent', delivered: '✓✓ Delivered', seen: '✓✓ Seen' };

// ---- Rendering ----
function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function createMessageElement(item) {
  const el = document.createElement('div');

  if (item.system) {
    el.className = 'system';
    el.textContent = item.text;
    return el;
  }

  const mine = me && item.from.id === me.id;
  el.className = `msg ${mine ? 'mine' : 'theirs'}`;

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${mine ? 'You' : item.from.name} · ${formatTime(item.time)}`;

  if (mine) {
    const statusEl = document.createElement('span');
    statusEl.className = `receipt ${item.status || ''}`.trim();
    statusEl.textContent = STATUS_LABEL[item.status] || '';
    meta.appendChild(statusEl);
    item._el = el;
  }

  const body = document.createElement('div');
  body.textContent = item.text; // textContent (not innerHTML) prevents XSS

  el.append(meta, body);
  return el;
}

function addItem(item) {
  messagesEl.appendChild(createMessageElement(item));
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

    const label = document.createElement('span');
    label.className = 'user-label';

    const dot = document.createElement('span');
    dot.className = `presence-dot ${u.online ? 'online' : 'offline'}`;
    dot.title = u.online ? 'Online' : 'Offline';

    const name = document.createElement('span');
    name.textContent = u.name;
    label.append(dot, name);
    btn.appendChild(label);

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

function isPeerOnline(peerId) {
  return users.some((u) => u.id === peerId && u.online !== false);
}

// Keep input enabled for offline peers too because messages persist in SQLite
function updateComposer() {
  const peerOnline = selectedId !== null && isPeerOnline(selectedId);
  const enabled = socket.connected && selectedId !== null;
  input.disabled = !enabled;
  sendBtn.disabled = !enabled;

  if (selectedId !== null) {
    peerNameEl.textContent = `Chat with ${selectedName} (${peerOnline ? 'online' : 'offline'})`;
  }

  if (!socket.connected) input.placeholder = 'Disconnected…';
  else if (selectedId === null) input.placeholder = 'Select a user first…';
  else if (!peerOnline) input.placeholder = `Message ${selectedName} (offline)…`;
  else input.placeholder = `Message ${selectedName}…`;
}

function setStatus(state) {
  statusEl.textContent = state;
  statusEl.className = `status ${state}`;
  updateComposer();
}

function renderTyping() {
  const name = selectedId !== null ? typingPeers.get(selectedId) : null;
  typingEl.hidden = !name;
  typingEl.textContent = name ? `${name} is typing...` : '';
}

function stopTyping(notify = true) {
  clearTimeout(typingTimer);
  typingTimer = null;
  if (typingTargetId !== null) {
    if (notify && socket.connected) socket.emit('typing:stop', { to: typingTargetId });
    typingTargetId = null;
  }
}

// ---- State changes ----
function updateLoadOlderButton() {
  const meta = selectedId !== null ? conversationMeta.get(selectedId) : null;
  loadOlderBtn.hidden = !(meta && meta.hasMore);
  loadOlderBtn.disabled = Boolean(meta && meta.loading);
  loadOlderBtn.textContent = meta && meta.loading ? 'Loading…' : 'Load older messages';
}

function loadConversationHistory(peerId, { beforeId = null } = {}) {
  if (!peerId || !socket.connected) return;
  if (!conversationMeta.has(peerId)) {
    conversationMeta.set(peerId, { loaded: false, hasMore: false, loading: false });
  }
  const meta = conversationMeta.get(peerId);
  if (meta.loading) return;

  meta.loading = true;
  if (peerId === selectedId) updateLoadOlderButton();

  socket.emit('conversation:history', { peerId, beforeId, limit: HISTORY_PAGE_SIZE }, (res) => {
    meta.loading = false;
    if (!res || !res.ok) {
      if (peerId === selectedId) {
        updateLoadOlderButton();
        pushToConversation(peerId, { system: true, text: 'Could not load message history' });
      }
      return;
    }

    const existing = conversations.get(peerId) || [];
    const existingIds = new Set(existing.filter((m) => !m.system && m.id).map((m) => m.id));

    if (beforeId === null) {
      const byId = new Map(res.messages.map((m) => [m.id, m]));
      for (const item of existing) {
        if (!item.system && item.id && !byId.has(item.id)) byId.set(item.id, item);
      }
      const merged = [...byId.values()].sort((a, b) => a.id - b.id);
      const systemNotes = existing.filter((item) => item.system);
      conversations.set(peerId, [...merged, ...systemNotes]);
      meta.loaded = true;
      meta.hasMore = res.hasMore;

      if (peerId === selectedId) {
        renderConversation();
        updateLoadOlderButton();
        markConversationSeen(peerId);
      }
    } else {
      const older = res.messages.filter((m) => !existingIds.has(m.id));
      conversations.set(peerId, [...older, ...existing]);
      meta.hasMore = res.hasMore;

      if (peerId === selectedId) {
        const prevHeight = messagesEl.scrollHeight;
        const frag = document.createDocumentFragment();
        older.forEach((item) => frag.appendChild(createMessageElement(item)));
        messagesEl.insertBefore(frag, messagesEl.firstChild);
        messagesEl.scrollTop += messagesEl.scrollHeight - prevHeight;
        updateLoadOlderButton();
      }
    }

    // Confirm delivery for any incoming 'sent' messages if tab is hidden or another peer
    for (const msg of res.messages) {
      if (me && msg.from.id !== me.id && msg.status === 'sent'
          && (peerId !== selectedId || document.visibilityState !== 'visible')) {
        socket.emit('message:delivered', { messageId: msg.id });
      }
    }
  });
}

loadOlderBtn.addEventListener('click', () => {
  if (selectedId === null) return;
  const oldest = (conversations.get(selectedId) || []).find((m) => !m.system && m.id);
  if (oldest) loadConversationHistory(selectedId, { beforeId: oldest.id });
});

function selectUser(u) {
  if (selectedId !== u.id) stopTyping();
  selectedId = u.id;
  selectedName = u.name;
  unread.delete(u.id);
  peerNameEl.textContent = `Chat with ${u.name}`;
  renderUsers();
  renderConversation();
  renderTyping();
  updateLoadOlderButton();
  updateComposer();

  const meta = conversationMeta.get(u.id);
  if (!meta || !meta.loaded) {
    loadConversationHistory(u.id);
  } else {
    markConversationSeen(u.id);
  }
  if (!input.disabled) input.focus();
}

function setMessageStatus(item, nextStatus) {
  if (!STATUS_RANK[nextStatus]) return;
  if (item.status && STATUS_RANK[nextStatus] <= STATUS_RANK[item.status]) return;
  item.status = nextStatus;

  if (item._el && item._el.isConnected) {
    const badge = item._el.querySelector('.receipt');
    if (badge) {
      badge.className = `receipt ${nextStatus}`;
      badge.textContent = STATUS_LABEL[nextStatus] || '';
    }
  }
}

function applyMessageStatus(messageIds, status, peerId = null) {
  const targets = peerId !== null ? [conversations.get(peerId) || []] : conversations.values();
  const remaining = new Set(messageIds);

  for (const list of targets) {
    for (const item of list) {
      if (!item.system && me && item.from.id === me.id && remaining.has(item.id)) {
        setMessageStatus(item, status);
        remaining.delete(item.id);
      }
    }
    if (remaining.size === 0) break;
  }

  for (const id of remaining) {
    const prev = pendingStatuses.get(id);
    if (!prev || STATUS_RANK[status] > STATUS_RANK[prev]) {
      pendingStatuses.set(id, status);
    }
  }
}

function markConversationSeen(peerId) {
  if (peerId === null || document.visibilityState !== 'visible') return;
  const unseenIds = (conversations.get(peerId) || [])
    .filter((item) => !item.system && item.from.id === peerId && item.status !== 'seen' && !item._seenSent)
    .map((item) => {
      item._seenSent = true;
      item.status = 'seen';
      return item.id;
    });

  if (unseenIds.length > 0) {
    socket.emit('message:seen', { messageIds: unseenIds });
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && selectedId !== null) {
    markConversationSeen(selectedId);
  }
});

// Store an item in the temporary UI cache; draw it only if that conversation is open
function pushToConversation(peerId, item) {
  if (!conversations.has(peerId)) conversations.set(peerId, []);
  const list = conversations.get(peerId);
  if (!item.system && item.id && list.some((m) => !m.system && m.id === item.id)) {
    return;
  }
  list.push(item);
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
  stopTyping(false);
  typingPeers.clear();
  renderTyping();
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
socket.on('welcome', ({ user, users: list, token, unread: serverUnread }) => {
  const sameIdentity = Boolean(me && me.id === user.id);
  if (token) setStoredToken(token);

  me = user;
  users = list;
  whoamiEl.textContent = me.name;

  if (!sameIdentity) {
    // First visit or replaced identity (invalid/expired token): reset conversation cache
    conversations.clear();
    conversationMeta.clear();
    unread.clear();
    pendingStatuses.clear();
    stopTyping(false);
    typingPeers.clear();
    selectedId = null;
    selectedName = '';
    peerNameEl.textContent = 'Select a user to start chatting';
    renderConversation();
    renderTyping();
  } else {
    // Reconnected as same identity: mark cached chats stale and re-sync open conversation from DB
    for (const meta of conversationMeta.values()) {
      meta.loaded = false;
    }
    if (selectedId !== null) loadConversationHistory(selectedId);
  }

  if (serverUnread && typeof serverUnread === 'object') {
    for (const [peerId, count] of Object.entries(serverUnread)) {
      if (peerId !== selectedId && count > 0) unread.set(peerId, count);
    }
  }

  updateLoadOlderButton();
  renderUsers();
  updateComposer();
});

socket.on('users', (list) => {
  const before = users;
  users = list;

  // Track online -> offline and offline -> online transitions
  before
    .filter((u) => me && u.id !== me.id && u.online !== false && !isPeerOnline(u.id))
    .forEach((gone) => {
      typingPeers.delete(gone.id);
      if (typingTargetId === gone.id) stopTyping(false);
      if (conversations.has(gone.id)) {
        pushToConversation(gone.id, { system: true, text: `${gone.name} went offline` });
      }
    });

  before
    .filter((u) => me && u.id !== me.id && u.online === false && isPeerOnline(u.id))
    .forEach((back) => {
      if (conversations.has(back.id)) {
        pushToConversation(back.id, { system: true, text: `${back.name} is back online` });
      }
    });

  renderUsers();
  renderTyping();
  updateComposer();
});

socket.on('private', (msg) => {
  const peer = msg.from.id === me.id ? msg.to : msg.from;

  if (msg.from.id === me.id && pendingStatuses.has(msg.id)) {
    msg.status = pendingStatuses.get(msg.id);
    pendingStatuses.delete(msg.id);
  }

  pushToConversation(peer.id, msg);

  if (msg.from.id !== me.id) {
    socket.emit('message:delivered', { messageId: msg.id });

    if (peer.id === selectedId && document.visibilityState === 'visible') {
      markConversationSeen(peer.id);
    } else if (!msg.replay && peer.id !== selectedId) {
      unread.set(peer.id, (unread.get(peer.id) || 0) + 1);
      renderUsers();
    }
  }
});

socket.on('message:status', ({ messageIds, status }) => {
  if (!Array.isArray(messageIds) || !STATUS_RANK[status]) return;
  applyMessageStatus(messageIds, status);
});

socket.on('typing:start', ({ from }) => {
  if (!from || (me && from.id === me.id)) return;
  typingPeers.set(from.id, from.name);
  renderTyping();
});

socket.on('typing:stop', ({ from }) => {
  if (!from) return;
  if (typingPeers.delete(from.id)) renderTyping();
});

// ---- Sending ----
input.addEventListener('input', () => {
  if (selectedId === null || !socket.connected || !isPeerOnline(selectedId)) return;

  if (!input.value.trim()) {
    stopTyping();
    return;
  }

  if (typingTargetId !== selectedId) {
    if (typingTargetId !== null) stopTyping();
    typingTargetId = selectedId;
    socket.emit('typing:start', { to: selectedId });
  }

  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, TYPING_TIMEOUT_MS);
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  const to = selectedId;
  if (!text || to === null || !socket.connected) return;

  stopTyping();
  const clientMessageId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  socket.timeout(5000).emit('private', { to, text, clientMessageId }, (err, res) => {
    if (err) return pushToConversation(to, { system: true, text: 'Message may not have been delivered (timeout)' });
    if (!res.ok) return pushToConversation(to, { system: true, text: `Message rejected: ${res.error}` });
    applyMessageStatus([res.id], 'sent', to);
  });
  input.value = ''; // the message appears when the server delivers it back
});