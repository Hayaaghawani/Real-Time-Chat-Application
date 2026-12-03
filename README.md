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

## Features
- Guest identity per connection (no login)
- Live list of online users
- Select a user and chat privately (only sender and recipient receive messages)
- Per-conversation history and unread badges (kept in the browser tab)
- Auto-reconnect, delivery acknowledgements and validation errors


## How private messaging works
1. On connect, the server creates a guest (`Guest-N`), makes the socket join the
   room `user:N`, and sends `welcome` (identity + online users) to that socket only.
2. The server broadcasts `users` to everyone on every join and leave.
3. The client keeps `selectedId` (who you are chatting with). Submitting the form runs
   `socket.emit('private', {to, text}, ack)`.
4. The server validates the payload, finds the recipient among online users, builds
   the message with `from` taken from the server-side `socket.data.user`, and runs
   `io.to('user:<recipient>').to('user:<sender>').emit('private', message)`.
5. Only those two sockets get the event. Each browser files the message under the
   conversation with the *other* person and shows it if that conversation is open,
   or increments the unread badge if not.


### Event contract
| Direction | Event | Payload |
|---|---|---|
| server → client | `welcome` | `{user, users}` |
| server → all | `users` | `[{id,name}]` |
| client → server | `private` | `{to, text}` + ack callback |
| server → ack | | `{ok:true,id}` or `{ok:false,error}` |
| server → sender + recipient | `private` | `{id, from, to, text, time}` |

Error codes: `INVALID_PAYLOAD`, `EMPTY_MESSAGE`, `SELF_MESSAGE`, `USER_OFFLINE`.

## How to test with two browsers
1. `npm start`
2. Open `http://localhost:3000` in two different browsers (or normal + incognito window). Each tab gets its own guest identity.
3. Send messages both ways and confirm they appear instantly.
4. Open DevTools → Network → Socket → Messages to see the raw frames.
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


