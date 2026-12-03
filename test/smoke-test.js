const assert = require('assert');
const { io } = require('socket.io-client');

const URL = process.env.URL || 'http://localhost:3000';

// Resolves once connected. `inbox` records every event the server pushes.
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
const isChat = (text) => isEvent('chat', (d) => d.text === text);

async function main() {
  console.log('1) Connect two guests');
  const a = await connect('A');
  const b = await connect('B');
  const wA = (await waitFor(a, isEvent('welcome'))).data;
  const wB = (await waitFor(b, isEvent('welcome'))).data;
  assert.notStrictEqual(wA.user.name, wB.user.name);
  console.log(`   ✔ ${wA.user.name} and ${wB.user.name} connected`);

  console.log('2) A -> B delivery + ack');
  let t = Date.now();
  const ack = await a.socket.emitWithAck('chat', 'hello from A');
  assert.strictEqual(ack.ok, true);
  const gotB = (await waitFor(b, isChat('hello from A'))).data;
  assert.strictEqual(gotB.user.name, wA.user.name);
  console.log(`   ✔ delivered and acknowledged in ${Date.now() - t} ms`);

  console.log('3) B -> A delivery');
  t = Date.now();
  await b.socket.emitWithAck('chat', 'hello from B');
  await waitFor(a, isChat('hello from B'));
  console.log(`   ✔ delivered in ${Date.now() - t} ms`);

  console.log('4) 20 rapid messages arrive in order');
  for (let i = 1; i <= 20; i++) a.socket.emit('chat', `burst-${i}`); // no ack requested
  await waitFor(b, isChat('burst-20'));
  const burst = b.inbox
    .filter((m) => m.event === 'chat' && m.data.text.startsWith('burst-'))
    .map((m) => m.data.text);
  assert.deepStrictEqual(burst, Array.from({ length: 20 }, (_, i) => `burst-${i + 1}`));
  console.log('   ✔ all 20 received in order');

  console.log('5) Invalid input is rejected through the ack');
  const empty = await a.socket.emitWithAck('chat', '   ');
  const wrong = await a.socket.emitWithAck('chat', 12345);
  assert.deepStrictEqual(empty, { ok: false, error: 'EMPTY_MESSAGE' });
  assert.deepStrictEqual(wrong, { ok: false, error: 'INVALID_TYPE' });
  console.log('   ✔ EMPTY_MESSAGE and INVALID_TYPE returned');

  console.log('6) B disconnects, A is notified');
  const nameB = wB.user.name;
  b.socket.disconnect();
  await waitFor(a, isEvent('system', (d) => d.text.includes(`${nameB} left`)));
  console.log('   ✔ A saw "left" notice');

  console.log('7) A fresh connection receives history and a new guest name');
  const b2 = await connect('B2');
  const wB2 = (await waitFor(b2, isEvent('welcome'))).data;
  assert.ok(wB2.history.some((m) => m.text === 'hello from A'));
  assert.notStrictEqual(wB2.user.name, nameB);
  console.log(`   ✔ connected as ${wB2.user.name} with history`);

  console.log('8) A client with reconnection ON recovers by itself after a dropped connection');
  const c = await connect('C', { reconnection: true, reconnectionDelay: 100 });
  const first = (await waitFor(c, isEvent('welcome'))).data.user.name;
  c.socket.io.engine.close(); // simulate a network drop
  const again = await waitFor(c, isEvent('welcome', (d) => d.user.name !== first), 3000);
  console.log(`   ✔ ${first} dropped, auto-reconnected as ${again.data.user.name}, no manual code`);

  [a, b2, c].forEach((x) => x.socket.disconnect());
  console.log('\nAll checks passed ✅');
}

main().catch((err) => { console.error('\n❌ FAILED:', err.message); process.exit(1); });