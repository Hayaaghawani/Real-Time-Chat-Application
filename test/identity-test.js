const assert = require('assert');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function startServer(port, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const srv = spawn('node', ['server.js'], {
      env: { ...process.env, PORT: String(port), ...extraEnv },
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
    srv.on('exit', (code) => reject(new Error(`Server exited early with code ${code}`)));
  });
}

function connectClient(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const socket = io(url, { transports: ['websocket'], reconnection: false, ...opts });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runMainSuite() {
  const port = 3461;
  const url = `http://localhost:${port}`;
  const srv = await startServer(port);

  try {
    // 1. First-time visitor
    console.log('1) First-time visitor receives UUID identity and signed token');
    const first = await connectClient(url);
    const w1 = await waitFor(first, 'welcome');
    assert.ok(UUID_V4_RE.test(w1.user.id), 'user.id must be a UUID v4');
    assert.ok(w1.user.name.startsWith('Guest-'), 'name should start with Guest-');
    assert.strictEqual(typeof w1.token, 'string');
    assert.strictEqual(w1.token.split('.').length, 2, 'token should be payload.signature');
    first.socket.disconnect();
    console.log(`   ✔ issued ${w1.user.name} (${w1.user.id})`);

    // 2. Browser refresh (brand new connection passing stored token)
    console.log('2) Browser refresh restores the same guest identity');
    const refreshed = await connectClient(url, { auth: { token: w1.token } });
    const wRefresh = await waitFor(refreshed, 'welcome');
    assert.strictEqual(wRefresh.user.id, w1.user.id);
    assert.strictEqual(wRefresh.user.name, w1.user.name);
    refreshed.socket.disconnect();
    console.log(`   ✔ restored ${wRefresh.user.name} after disconnect + fresh connect`);

    // 3. Socket.IO automatic reconnection
    console.log('3) Socket.IO automatic reconnection preserves identity');
    let savedToken = null;
    const auto = await connectClient(url, {
      reconnection: true,
      reconnectionDelay: 50,
      auth: (cb) => cb({ token: savedToken }),
    });
    const wAuto1 = await waitFor(auto, 'welcome');
    savedToken = wAuto1.token;
    auto.socket.io.engine.close();
    const wAuto2 = await waitFor(auto, 'welcome');
    assert.strictEqual(wAuto2.user.id, wAuto1.user.id);
    assert.strictEqual(wAuto2.user.name, wAuto1.user.name);
    console.log(`   ✔ auto-reconnected with same identity ${wAuto2.user.name}`);

    // 4. Two different browsers receive different identities
    console.log('4) Two different browsers receive distinct identities');
    const browserB = await connectClient(url);
    const wB = await waitFor(browserB, 'welcome');
    assert.notStrictEqual(wB.user.id, wAuto1.user.id);
    assert.notStrictEqual(wB.token, wAuto1.token);
    console.log(`   ✔ browser A=${wAuto1.user.name}, browser B=${wB.user.name}`);

    // 5. Two tabs sharing the same identity (same localStorage token)
    console.log('5) Two tabs in the same browser share identity without duplicating onlineUsers');
    const tab2 = await connectClient(url, { auth: { token: savedToken } });
    const wTab2 = await waitFor(tab2, 'welcome');
    assert.strictEqual(wTab2.user.id, wAuto1.user.id);
    const matchesInUsers = wTab2.users.filter((u) => u.id === wAuto1.user.id);
    assert.strictEqual(matchesInUsers.length, 1, 'onlineUsers must deduplicate same user across tabs');

    // Message from browser B reaches both tab1 (auto) and tab2
    const ack = await browserB.socket.emitWithAck('private', { to: wAuto1.user.id, text: 'hello both tabs' });
    assert.strictEqual(ack.ok, true);
    const msgTab1 = await waitFor(auto, 'private', (m) => m.text === 'hello both tabs');
    const msgTab2 = await waitFor(tab2, 'private', (m) => m.text === 'hello both tabs');
    assert.strictEqual(msgTab1.id, msgTab2.id);

    // Closing tab1 keeps user online via tab2
    browserB.inbox.length = 0;
    auto.socket.disconnect();
    const usersAfterTab1Close = await waitFor(browserB, 'users');
    assert.ok(usersAfterTab1Close.some((u) => u.id === wAuto1.user.id), 'user stays online while tab2 is open');
    tab2.socket.disconnect();
    browserB.socket.disconnect();
    console.log('   ✔ shared identity, deduplicated onlineUsers, delivered to both tabs, stayed online on 1 tab close');

    // 6. Invalid or modified token is rejected and replaced
    console.log('6) Invalid or modified token cannot spoof identity');
    const [encodedPayload, sig] = w1.token.split('.');
    const decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    decoded.name = 'Admin-Spoof';
    const tamperedPayload = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    const tamperedToken = `${tamperedPayload}.${sig}`;

    for (const badToken of [tamperedToken, `${encodedPayload}.badsignature`, 'not-even-a-token']) {
      const attacker = await connectClient(url, { auth: { token: badToken } });
      const wAttacker = await waitFor(attacker, 'welcome');
      assert.notStrictEqual(wAttacker.user.id, w1.user.id, 'must not restore victim ID');
      assert.notStrictEqual(wAttacker.user.name, 'Admin-Spoof', 'must not trust tampered name');
      assert.notStrictEqual(wAttacker.token, badToken, 'must issue a new valid token');
      attacker.socket.disconnect();
    }
    console.log('   ✔ tampered & malformed tokens rejected; fresh identities issued');
  } finally {
    srv.kill();
  }
}

async function runExpirySuite() {
  console.log('7) Expired token is rejected and replaced with a new identity');
  const port = 3462;
  const url = `http://localhost:${port}`;
  const srv = await startServer(port, { GUEST_TOKEN_TTL_MS: '80' });

  try {
    const c1 = await connectClient(url);
    const w1 = await waitFor(c1, 'welcome');
    c1.socket.disconnect();

    await sleep(120); // wait past the 80ms TTL

    const c2 = await connectClient(url, { auth: { token: w1.token } });
    const w2 = await waitFor(c2, 'welcome');
    assert.notStrictEqual(w2.user.id, w1.user.id, 'expired token must not restore old identity');
    assert.notStrictEqual(w2.token, w1.token, 'must issue a new token after expiry');
    c2.socket.disconnect();
    console.log(`   ✔ expired ${w1.user.name} replaced with fresh ${w2.user.name}`);
  } finally {
    srv.kill();
  }
}

(async () => {
  await runMainSuite();
  await runExpirySuite();
  console.log('\nAll identity tests passed ✅');
})().catch((err) => {
  console.error('\n❌ FAILED:', err);
  process.exit(1);
});
