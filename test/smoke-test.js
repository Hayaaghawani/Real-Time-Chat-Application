const assert = require('assert');
const WebSocket = require('ws');

const URL = process.env.URL || 'ws://localhost:3000';

function connect(label) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const client = { label, ws, inbox: [] };
    ws.on('message', (raw) => client.inbox.push(JSON.parse(raw.toString())));
    ws.on('open', () => resolve(client));
    ws.on('error', reject);
  });
}

// Resolve when a message matching `predicate` shows up in the client's inbox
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

const chat = (client, text) => client.ws.send(JSON.stringify({ type: 'chat', text }));
const isChat = (text) => (m) => m.type === 'chat' && m.text === text;

async function main() {
  console.log('1) Connect two guests');
  const a = await connect('A');
  const b = await connect('B');
  const welcomeA = await waitFor(a, (m) => m.type === 'welcome');
  const welcomeB = await waitFor(b, (m) => m.type === 'welcome');
  assert.notStrictEqual(welcomeA.user.name, welcomeB.user.name);
  console.log(`   ✔ ${welcomeA.user.name} and ${welcomeB.user.name} connected`);

  console.log('2) A -> B delivery');
  let t = Date.now();
  chat(a, 'hello from A');
  const gotB = await waitFor(b, isChat('hello from A'));
  assert.strictEqual(gotB.user.name, welcomeA.user.name);
  console.log(`   ✔ delivered in ${Date.now() - t} ms`);

  console.log('3) B -> A delivery');
  t = Date.now();
  chat(b, 'hello from B');
  await waitFor(a, isChat('hello from B'));
  console.log(`   ✔ delivered in ${Date.now() - t} ms`);

  console.log('4) 20 rapid messages arrive in order');
  for (let i = 1; i <= 20; i++) chat(a, `burst-${i}`);
  await waitFor(b, isChat('burst-20'));
  const burst = b.inbox.filter((m) => m.type === 'chat' && m.text.startsWith('burst-'))
                       .map((m) => m.text);
  assert.deepStrictEqual(burst, Array.from({ length: 20 }, (_, i) => `burst-${i + 1}`));
  console.log('   ✔ all 20 received in order');

  console.log('5) B disconnects, A is notified');
  const nameB = welcomeB.user.name;
  b.ws.close();
  await waitFor(a, (m) => m.type === 'system' && m.text.includes(`${nameB} left`));
  console.log('   ✔ A saw "left" notice');

  console.log('6) B reconnects and receives history');
  const b2 = await connect('B2');
  const welcomeB2 = await waitFor(b2, (m) => m.type === 'welcome');
  assert.ok(welcomeB2.history.some((m) => m.text === 'hello from A'));
  assert.notStrictEqual(welcomeB2.user.name, nameB); // new connection = new guest
  console.log(`   ✔ reconnected as ${welcomeB2.user.name} with history`);

  a.ws.close(); b2.ws.close();
  console.log('\nAll checks passed ✅');
}

main().catch((err) => { console.error('\n❌ FAILED:', err.message); process.exit(1); });