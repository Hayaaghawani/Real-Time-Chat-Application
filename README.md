# Real-Time Chat (Node.js + WebSockets)

A minimal chat app where guests chat instantly across browsers. No login, no database. Messages live in server memory.

## Tech
- **Backend:** Node.js, Express (static files), Socket.IO
- **Frontend:** HTML, CSS, vanilla JavaScript + the Socket.IO browser client
  (served automatically at `/socket.io/socket.io.js`)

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
| `server.js` | HTTP server + socketIO server, guest identity, broadcast, history |
| `public/index.html` | Chat markup |
| `public/style.css` | Styling |
| `public/app.js` | Client sokcetIO logic, rendering |
| `test/smoke-test.js` | Automated two-client test |

## How Socket.IO works in this project
1. The page loads over HTTP and includes `/socket.io/socket.io.js`.
2. `app.js` calls `io()`. The client opens an Engine.IO connection (starting with
   HTTP long-polling, then upgrading to a WebSocket).
3. The server's `io.on('connection')` fires, assigns a guest identity and emits
   `welcome` (to that client only) and `system` (to everyone).
4. When the user submits the form, the client does
   `socket.emit('chat', text, ackCallback)`.
5. The server validates, stamps it with user, time and id, stores it in history,
   runs `io.emit('chat', message)` (broadcast) and answers the sender's ack
   with `{ok:true}` or `{ok:false, error}`.
6. Every browser's `socket.on('chat')` renders the message. No refresh needed.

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
4. Open DevTools → Network → Socket → Messages to see the raw frames.
5. Stop and restart the server, or close and reopen a tab, to see disconnect and reconnect behaviour.
6. Automated check (server must be running): `npm test`

### Event contract
| Direction | Event | Payload |
|---|---|---|
| server → client | `welcome` | `{user, history, onlineCount}` |
| client → server | `chat` | `text` + ack callback |
| server → ack | | `{ok:true,id}` or `{ok:false,error}` |
| server → all | `chat` | `{id, user, text, time}` |
| server → all | `system` | `{text, onlineCount, time}` |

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


