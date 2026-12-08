const assert = require('assert');
const { io } = require('socket.io-client');

const URL = process.env.URL || 'http://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(label, opts = {}) {
  return new Promise((resolve, reject) => {
    const socket = io(URL, { transports: ['websocket'], reconnection: false, ...opts });
    const client = { label, socket, inbox: [] };
    socket.onAny((event, data) => client.inbox.push({ event, data }));
    socket.on('connect', () => resolve(client));
    socket.on('connect_error', reject);
  });
}

function waitFor(client, predicate, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = client.inbox.find(predicate);
      if (found) { clearInterval(timer); resolve(found); }
      else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error(`${client.label}: timed out waiting for message`));
      }
    }, 10);
  });
}

const isEvent = (name, pred = () => true) => (m) => m.event === name && pred(m.data);
const isPrivate = (text) => isEvent('private', (d) => d.text === text);
const privates = (client) => client.inbox.filter((m) => m.event === 'private');

async function main() {
  console.log('1) Connect three guests and receive the users list');
  const a = await connect('A');
  const b = await connect('B');
  const c = await connect('C');
  const wA = (await waitFor(a, isEvent('welcome'))).data;
  const wB = (await waitFor(b, isEvent('welcome'))).data;
  const wC = (await waitFor(c, isEvent('welcome'))).data;
  assert.strictEqual(new Set([wA.user.id, wB.user.id, wC.user.id]).size, 3);
  assert.ok(wC.users.some((u) => u.id === wA.user.id), 'C should see A in its list');
  await waitFor(a, isEvent('users', (list) => list.length >= 3)); // A was told about B and C
  console.log(`   ✔ ${wA.user.name}, ${wB.user.name}, ${wC.user.name} connected and see each other`);

  console.log('2) A -> B is delivered to B and echoed to A, and C receives NOTHING');
  const t = Date.now();
  const ack = await a.socket.emitWithAck('private', { to: wB.user.id, text: 'secret A to B' });
  assert.strictEqual(ack.ok, true);
  const gotB = (await waitFor(b, isPrivate('secret A to B'))).data;
  await waitFor(a, isPrivate('secret A to B'));
  assert.strictEqual(gotB.from.id, wA.user.id);
  assert.strictEqual(gotB.to.id, wB.user.id);
  await sleep(300); // give a (buggy) broadcast time to reach C
  assert.strictEqual(privates(c).length, 0, 'C must not receive private messages');
  console.log(`   ✔ delivered in ${Date.now() - t} ms, C saw 0 private messages`);

  console.log('3) B -> A reply');
  await b.socket.emitWithAck('private', { to: wA.user.id, text: 'reply B to A' });
  await waitFor(a, isPrivate('reply B to A'));
  assert.strictEqual(privates(c).length, 0);
  console.log('   ✔ delivered, C still saw nothing');

  console.log('4) 20 rapid messages arrive in order');
  for (let i = 1; i <= 20; i++) a.socket.emit('private', { to: wB.user.id, text: `burst-${i}` });
  await waitFor(b, isPrivate('burst-20'));
  const burst = privates(b).map((m) => m.data.text).filter((x) => x.startsWith('burst-'));
  assert.deepStrictEqual(burst, Array.from({ length: 20 }, (_, i) => `burst-${i + 1}`));
  console.log('   ✔ all 20 received in order');

  console.log('5) Invalid input is rejected through the ack');
  const bad = (payload) => a.socket.emitWithAck('private', payload);
  assert.deepStrictEqual(await bad({ to: wB.user.id, text: '   ' }), { ok: false, error: 'EMPTY_MESSAGE' });
  assert.deepStrictEqual(await bad({ to: wA.user.id, text: 'me' }),  { ok: false, error: 'SELF_MESSAGE' });
  assert.deepStrictEqual(await bad({ to: '00000000-0000-4000-8000-000000000000', text: 'hi' }), { ok: false, error: 'USER_NOT_FOUND' });
  assert.deepStrictEqual(await bad('just a string'),                 { ok: false, error: 'INVALID_PAYLOAD' });
  assert.deepStrictEqual(await bad({ to: 9999, text: 'hi' }),        { ok: false, error: 'INVALID_PAYLOAD' });
  assert.deepStrictEqual(await bad({ to: 'two', text: 'hi' }),       { ok: false, error: 'INVALID_PAYLOAD' });
  console.log('   ✔ EMPTY_MESSAGE, SELF_MESSAGE, USER_NOT_FOUND, INVALID_PAYLOAD returned');

  console.log('6) A client cannot fake the sender');
  await a.socket.emitWithAck('private', { to: wB.user.id, text: 'spoof attempt', from: wC.user });
  const spoof = (await waitFor(b, isPrivate('spoof attempt'))).data;
  assert.strictEqual(spoof.from.id, wA.user.id);
  console.log('   ✔ "from" is still A, because the server ignores client-supplied identity');

  console.log('7) B disconnects: A sees B offline (still chatable), C removes B, offline msg saves');
  a.inbox.length = 0; c.inbox.length = 0; // forget old events so we only see new ones
  b.socket.disconnect();
  await waitFor(a, isEvent('users', (list) => list.some((u) => u.id === wB.user.id && u.online === false)));
  await waitFor(c, isEvent('users', (list) => !list.some((u) => u.id === wB.user.id)));
  const toOffline = await a.socket.emitWithAck('private', { to: wB.user.id, text: 'anyone there?' });
  assert.strictEqual(toOffline.ok, true);
  console.log('   ✔ A sees B as offline, C no longer sees B, offline message persisted');

  console.log('8) A client with reconnection ON keeps its guest identity via auth token');
  let storedToken = null;
  const d = await connect('D', {
    reconnection: true,
    reconnectionDelay: 100,
    auth: (cb) => cb({ token: storedToken }),
  });
  const firstWelcome = (await waitFor(d, isEvent('welcome'))).data;
  storedToken = firstWelcome.token;
  d.inbox.length = 0;
  d.socket.io.engine.close(); // simulate a network drop
  const again = await waitFor(d, isEvent('welcome'), 3000);
  assert.strictEqual(again.data.user.id, firstWelcome.user.id);
  assert.strictEqual(again.data.user.name, firstWelcome.user.name);
  console.log(`   ✔ ${firstWelcome.user.name} dropped and reconnected with same identity`);

  [a, c, d].forEach((x) => x.socket.disconnect());
  console.log('\nAll checks passed ✅');
}

main().catch((err) => { console.error('\n❌ FAILED:', err.message); process.exit(1); });