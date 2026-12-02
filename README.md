# Real-Time Chat (Node.js + WebSockets)

A minimal chat app where guests chat instantly across browsers. No login, no database. Messages live in server memory.

## Tech
- **Backend:** Node.js, Express (static files), `ws` (WebSockets)
- **Frontend:** HTML, CSS, vanilla JavaScript (browser-native `WebSocket` API)

## Install
```bash
npm install
```

## Run
```bash
npm start
# open http://localhost:3000
```
Use `PORT=4000 npm start` for a different port.

## Project structure
| Path | Purpose |
|---|---|
| `server.js` | HTTP server + WebSocket server, guest identity, broadcast, history |
| `public/index.html` | Chat markup |
| `public/style.css` | Styling |
| `public/app.js` | Client WebSocket logic, rendering, auto-reconnect |
| `test/smoke-test.js` | Automated two-client test |

## How WebSockets work in this project
1. The browser requests the page over normal HTTP.
2. `app.js` runs `new WebSocket('ws://host')`, which sends an HTTP request with `Upgrade: websocket`.
3. The server answers `101 Switching Protocols`. The same TCP connection stays open and becomes a **full-duplex** channel.
4. Either side can now send frames at any time with no request/response cycle.
5. When a user sends a message, the client sends JSON `{type:"chat", text}`. The server validates it, stamps it with the user, time and id, stores it in history, then loops over `wss.clients` and sends it to every open socket (**broadcast**).
6. Each browser's `message` event fires and the DOM is updated, so no refresh is needed.

### Message protocol
| Direction | Payload |
|---|---|
| client → server | `{type:"chat", text}` |
| server → client | `{type:"welcome", user, history, onlineCount}` |
| server → client | `{type:"chat", id, user, text, time}` |
| server → client | `{type:"system", text, onlineCount, time}` |

## How to test with two browsers
1. `npm start`
2. Open `http://localhost:3000` in two different browsers (or normal + incognito window). Each tab gets its own guest identity.
3. Send messages both ways and confirm they appear instantly.
4. Open DevTools → Network → WS → Messages to see the raw frames.
5. Stop and restart the server, or close and reopen a tab, to see disconnect and reconnect behaviour.
6. Automated check (server must be running): `npm test`

## Test results
| Scenario | Result |
|---|---|
| Two browsers connect with different guest names | ✅ |
| Browser 1 → Browser 2 instant delivery | ✅ |
| Browser 2 → Browser 1 instant delivery | ✅ |
| No page refresh | ✅ |
| 20 rapid messages arrive in order | ✅ |
| Disconnect shows "left" notice | ✅ |
| Reconnect gets history and a new guest name | ✅ |
| Server restart: clients auto-reconnect, history empty | ✅ |

