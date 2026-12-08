const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

function startServer(port, dbPath) {
  return new Promise((resolve, reject) => {
    const srv = spawn('node', ['server.js'], {
      env: { ...process.env, PORT: String(port), DB_PATH: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onData = (chunk) => {
      if (chunk.toString().includes('Chat server running')) {
        srv.stdout.off('data', onData);
        resolve(srv);
      }
    };
    srv.stdout.on('data', onData);
    srv.stderr.on('data', (d) => reject(new Error(d.toString())));
  });
}

function stopServer(srv) {
  return new Promise((resolve) => {
    if (srv.killed || srv.exitCode !== null) return resolve();
    srv.once('exit', () => resolve());
    srv.kill();
  });
}

function connectClient(url, token = null) {
  return new Promise((resolve, reject) => {
    const socket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      auth: token ? { token } : {},
    });
    const inbox = [];
    socket.onAny((event, data) => inbox.push({ event, data }));
    socket.on('connect', () => resolve({ socket, inbox }));
    socket.on('connect_error', reject);
  });
}

function waitFor(client, event, pred = () => true, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const idx = client.inbox.findIndex((m) => m.event === event && pred(m.data));
      if (idx !== -1) {
        clearInterval(timer);
        resolve(client.inbox.splice(idx, 1)[0].data);
      } else if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for ${event}`));
      }
    }, 10);
  });
}

async function runIntegrationSuite() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-sqlite-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const port = 3471;
  const url = `http://localhost:${port}`;

  let srv = await startServer(port, dbPath);
  let tokenA;
  let tokenB;
  let userA;
  let userB;

  try {
    // 1. Sending & receiving + duplicate clientMessageId protection
    console.log('1) Send/receive messages and deduplicate clientMessageId');
    const a = await connectClient(url);
    const b = await connectClient(url);
    const wA = await waitFor(a, 'welcome');
    const wB = await waitFor(b, 'welcome');
    tokenA = wA.token;
    tokenB = wB.token;
    userA = wA.user;
    userB = wB.user;

    const clientMsgId = 'retry-key-1';
    const ack1 = await a.socket.emitWithAck('private', {
      to: userB.id,
      text: 'msg-1',
      clientMessageId: clientMsgId,
    });
    assert.strictEqual(ack1.ok, true);
    const rxB1 = await waitFor(b, 'private', (m) => m.id === ack1.id);
    assert.strictEqual(rxB1.text, 'msg-1');

    // Duplicate send with same clientMessageId should not create a second row or broadcast again
    const ackDup = await a.socket.emitWithAck('private', {
      to: userB.id,
      text: 'msg-1',
      clientMessageId: clientMsgId,
    });
    assert.strictEqual(ackDup.ok, true);
    assert.strictEqual(ackDup.id, ack1.id);
    assert.strictEqual(ackDup.duplicate, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(
      b.inbox.filter((m) => m.event === 'private' && m.data.id === ack1.id).length,
      0,
      'duplicate request must not re-broadcast'
    );

    // 2. Updating delivery and seen receipts + preventing backward transitions
    console.log('2) Persist delivered/seen receipts and block backward transitions');
    b.socket.emit('message:delivered', { messageId: ack1.id });
    const stDel = await waitFor(a, 'message:status', (d) => d.status === 'delivered');
    assert.deepStrictEqual(stDel.messageIds, [ack1.id]);

    // Wrong actor (A trying to mark own message seen) must be ignored
    a.socket.emit('message:seen', { messageIds: [ack1.id] });
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(a.inbox.filter((m) => m.event === 'message:status').length, 0);

    b.socket.emit('message:seen', { messageIds: [ack1.id] });
    const stSeen = await waitFor(a, 'message:status', (d) => d.status === 'seen');
    assert.deepStrictEqual(stSeen.messageIds, [ack1.id]);

    // Backward transition (delivered after seen) must be ignored
    b.socket.emit('message:delivered', { messageId: ack1.id });
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(a.inbox.filter((m) => m.event === 'message:status').length, 0);

    // Send 24 more messages (25 total) for pagination test, leaving #25 delivered-unread
    for (let i = 2; i <= 25; i++) {
      const r = await a.socket.emitWithAck('private', { to: userB.id, text: `msg-${i}` });
      assert.strictEqual(r.ok, true);
      await waitFor(b, 'private', (m) => m.id === r.id);
      b.socket.emit('message:delivered', { messageId: r.id });
      await waitFor(a, 'message:status', (d) => d.status === 'delivered' && d.messageIds.includes(r.id));
    }
    a.socket.disconnect();
    b.socket.disconnect();
    console.log('   ✔ 25 messages stored, deduplicated, and statuses persisted');

    // 3. Refresh both clients (same server) + verify unread counts survive refresh
    console.log('3) Refresh both clients and verify history + unread counts');
    const aRef = await connectClient(url, tokenA);
    const bRef = await connectClient(url, tokenB);
    await waitFor(aRef, 'welcome');
    const wBRef = await waitFor(bRef, 'welcome');
    assert.strictEqual(wBRef.unread[userA.id], 24, '24 delivered-but-unseen messages should be unread');
    aRef.socket.disconnect();
    bRef.socket.disconnect();
    console.log('   ✔ unread counts survived refresh of both clients');

    // 4. Restart the Node.js server against the same SQLite DB
    console.log('4) Restart server and verify messages, statuses, and ID sequence survive');
    await stopServer(srv);
    srv = await startServer(port, dbPath);

    const a2 = await connectClient(url, tokenA);
    const b2 = await connectClient(url, tokenB);
    await waitFor(a2, 'welcome');
    await waitFor(b2, 'welcome');

    // 5. Paginated loading of older messages (25 messages, page size 10 -> 10, 10, 5)
    console.log('5) Load paginated conversation history (page 1, page 2, page 3)');
    const p1 = await b2.socket.emitWithAck('conversation:history', { peerId: userA.id, limit: 10 });
    assert.strictEqual(p1.ok, true);
    assert.strictEqual(p1.hasMore, true);
    assert.strictEqual(p1.messages.length, 10);
    assert.strictEqual(p1.messages[0].text, 'msg-16');
    assert.strictEqual(p1.messages[9].text, 'msg-25');

    const p2 = await b2.socket.emitWithAck('conversation:history', {
      peerId: userA.id,
      beforeId: p1.messages[0].id,
      limit: 10,
    });
    assert.strictEqual(p2.ok, true);
    assert.strictEqual(p2.hasMore, true);
    assert.strictEqual(p2.messages.length, 10);
    assert.strictEqual(p2.messages[0].text, 'msg-6');
    assert.strictEqual(p2.messages[9].text, 'msg-15');

    const p3 = await b2.socket.emitWithAck('conversation:history', {
      peerId: userA.id,
      beforeId: p2.messages[0].id,
      limit: 10,
    });
    assert.strictEqual(p3.ok, true);
    assert.strictEqual(p3.hasMore, false);
    assert.strictEqual(p3.messages.length, 5);
    assert.strictEqual(p3.messages[0].text, 'msg-1');
    assert.strictEqual(p3.messages[0].status, 'seen', 'msg-1 seen status persisted across restart');
    assert.strictEqual(p3.messages[4].text, 'msg-5');

    // Sending a new message after restart must continue AUTOINCREMENT id past previous max
    const prevMaxId = p1.messages[p1.messages.length - 1].id;
    const postRestartAck = await a2.socket.emitWithAck('private', { to: userB.id, text: 'after-restart' });
    assert.strictEqual(postRestartAck.ok, true);
    assert.strictEqual(postRestartAck.id, prevMaxId + 1);
    await waitFor(b2, 'private', (m) => m.id === postRestartAck.id);

    // Offline messaging: B disconnects, A still sees B (online: false) and sends a message,
    // then B reconnects and receives the pending message + unread count.
    b2.socket.disconnect();
    const listWithOfflineB = await waitFor(
      a2,
      'users',
      (list) => list.some((u) => u.id === userB.id && u.online === false)
    );
    assert.ok(listWithOfflineB.some((u) => u.id === userB.id && u.online === false));

    const offlineAck = await a2.socket.emitWithAck('private', {
      to: userB.id,
      text: 'sent-while-offline',
    });
    assert.strictEqual(offlineAck.ok, true);
    const echoOnA = await waitFor(a2, 'private', (m) => m.id === offlineAck.id);
    assert.strictEqual(echoOnA.status, 'sent');

    const b3 = await connectClient(url, tokenB);
    const wB3 = await waitFor(b3, 'welcome');
    assert.strictEqual(wB3.unread[userA.id], 26); // 24 previous unread + after-restart + sent-while-offline
    const replayed = await waitFor(b3, 'private', (m) => m.id === offlineAck.id);
    assert.strictEqual(replayed.text, 'sent-while-offline');
    assert.strictEqual(replayed.replay, true);

    a2.socket.disconnect();
    b3.socket.disconnect();
    console.log('   ✔ history, statuses, pagination, offline send/replay, and ID sequence survived');
  } finally {
    await stopServer(srv);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runDbFailureSuite() {
  console.log('6) Database failure returns DB_ERROR and prevents broadcast');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-dbfail-'));
  const dbPath = path.join(tmpDir, 'fail.db');
  process.env.DB_PATH = dbPath;

  // Load server module directly on an ephemeral port so we can close db to simulate DB outage
  const { server, db } = require('../server');
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const url = `http://localhost:${port}`;

  try {
    const a = await connectClient(url);
    const b = await connectClient(url);
    await waitFor(a, 'welcome');
    const wB = await waitFor(b, 'welcome');

    // Simulate database failure (connection closed / unavailable)
    db.close();

    const sendRes = await a.socket.emitWithAck('private', { to: wB.user.id, text: 'should fail' });
    assert.deepStrictEqual(sendRes, { ok: false, error: 'DB_ERROR' });

    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(
      b.inbox.filter((m) => m.event === 'private').length,
      0,
      'must not broadcast message if DB save failed'
    );

    const histRes = await a.socket.emitWithAck('conversation:history', { peerId: wB.user.id });
    assert.deepStrictEqual(histRes, { ok: false, error: 'DB_ERROR' });

    a.socket.disconnect();
    b.socket.disconnect();
    console.log('   ✔ DB_ERROR returned cleanly and zero phantom broadcasts emitted');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  await runIntegrationSuite();
  await runDbFailureSuite();
  console.log('\nAll persistence tests passed ✅');
})().catch((err) => {
  console.error('\n❌ FAILED:', err);
  process.exit(1);
});
