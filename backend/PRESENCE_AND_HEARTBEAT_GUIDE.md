# WebSocket Presence & Heartbeat Implementation Guide

This guide walks through how to implement **Step 4 (Users Leaving)**, **Step 5 (Presence Events)**, and **Step 6 (Ping/Pong Heartbeats)** in your codebase, explaining **why** each piece works and **where** every line belongs.

---

## Mental Model: How Presence & Liveness Work Together

You already have **Step 3** working in [`backend/websocket/websocketServer.js`](websocket/websocketServer.js):
- `room.clients`: every active `WebSocket` socket in the room (used for broadcasting).
- `room.connectionsByUser`: a `Map<userId, Set<WebSocket>>` tracking **how many tabs/sockets** each user currently has open in that room.

Here is the lifecycle of a user across multiple tabs:

```text
Tab 1 connects + room.join  ──▶ connectionsByUser["user-123"] = Set{ws1} (size 1) ──▶ broadcast user.joined
Tab 2 connects + room.join  ──▶ connectionsByUser["user-123"] = Set{ws1, ws2} (size 2) ──▶ NO broadcast
Tab 1 closes                ──▶ connectionsByUser["user-123"] = Set{ws2} (size 1) ──▶ NO broadcast
Tab 2 closes (or times out) ──▶ connectionsByUser["user-123"] = Set{} (size 0) ──▶ delete key + broadcast user.left
```

And if Tab 2's Wi-Fi drops without sending a TCP/WebSocket close frame:

```text
Every 30s (heartbeatInterval):
  ws.isAlive === true?
    ├─ YES ──▶ set ws.isAlive = false, send ws.ping()
    │            └─ browser replies with pong ──▶ ws.on("pong") sets ws.isAlive = true
    └─ NO  ──▶ no pong arrived in ~30s ──▶ ws.terminate()
                                              └─ triggers ws.on("close") ──▶ runs leaveRoom(ws)
```

---

## Step 4: Handle Users Leaving (`leaveRoom`)

### Where to edit
In [`backend/websocket/websocketServer.js`](websocket/websocketServer.js), replace the existing `leaveRoom(ws)` function at **lines 93–111**.

### Current code (lines 93–111)
```js
function leaveRoom(ws) {
    const room = ws.room;

    if (!room) return;

    room.clients.delete(ws);
    ws.room = null;

    console.log(`Client left document ${room.documentId}`);

    room.saveQueue.finally(() => {
        if (
            room.clients.size === 0 &&
            rooms.get(room.documentId) === room
        ) {
            rooms.delete(room.documentId);
        }
    });
}
```

### New code to replace lines 93–111
```js
function leaveRoom(ws) {
    const room = ws.room;

    if (!room) return;

    const userId = ws.userId;

    // 1. Remove this socket from the room's broadcast set FIRST
    room.clients.delete(ws);

    // 2. Remove this socket from the per-user connection Set
    const userConnections = room.connectionsByUser.get(userId);

    if (userConnections) {
        userConnections.delete(ws);

        // Only broadcast user.left when this user has NO tabs left in the room
        if (userConnections.size === 0) {
            room.connectionsByUser.delete(userId);

            broadcastToRoom(room, {
                type: "user.left",
                payload: {
                    userId
                }
            });
        }
    }

    ws.room = null;

    console.log(`Client left document ${room.documentId}`);

    // 3. Only schedule room eviction when ZERO sockets remain in the room
    if (room.clients.size === 0) {
        room.saveQueue.finally(() => {
            if (
                room.clients.size === 0 &&
                rooms.get(room.documentId) === room
            ) {
                rooms.delete(room.documentId);
            }
        });
    }
}
```

### Why each detail matters
1. **Why delete from `room.clients` *before* `broadcastToRoom`?**
   Notice `broadcastToRoom(room, { type: "user.left", ... })` omits the 3rd `sender` argument. Deleting `ws` from `room.clients` first guarantees we never try to send `user.left` back to the disconnecting socket itself — every *remaining* client gets it.
2. **Why `if (userConnections.size === 0)`?**
   If `user-123` has 2 tabs open and closes Tab 1, `userConnections.size` drops from `2` to `1`. They are still in the room on Tab 2, so we must **not** delete `"user-123"` from `connectionsByUser` or tell everyone they left.
3. **Why wrap `room.saveQueue.finally(...)` inside `if (room.clients.size === 0)`?**
   Previously, every single client leaving attached another `.finally(...)` callback to `saveQueue`, even when other clients were still connected. Checking `room.clients.size === 0` first avoids unnecessary callbacks while still guarding against a race inside `finally` (in case someone re-joined while a DB save was still finishing).
4. **Why does this cover *all* disconnect cases automatically?**
   - Normal tab close → `ws.on("close")` (line 475) calls `leaveRoom(ws)`.
   - Heartbeat timeout (`ws.terminate()`) → triggers `ws.on("close")` → calls `leaveRoom(ws)`.
   - Switching to a different document → `room.join` (line 403) calls `leaveRoom(ws)` before joining the new room.

---

## Step 5: Presence Events in the Protocol

### Backend check (already in place!)
In `backend/websocket/websocketServer.js`:
- `room.joined` already sends `onlineUsers: getOnlineUsers(room)` (**lines 396 & 415**).
- `user.joined` already broadcasts `{ type: "user.joined", payload: { userId: ws.userId } }` when `isFirstConnection` is `true` (**lines 419–430**).
- `user.left` will broadcast `{ type: "user.left", payload: { userId } }` once you update `leaveRoom(ws)` in Step 4 above.

### Frontend types to update (`frontend/src/types.ts`)
When you connect presence to the UI later, TypeScript needs to know about `onlineUsers`, `user.joined`, and `user.left`.

**Where to edit:** [`frontend/src/types.ts`](../frontend/src/types.ts), lines **130–150**.

Replace:
```ts
export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        canvas: CanvasDocument;
      };
    }
  | ElementOperation
  | {
      type: "operation.ack";
      payload: {
        operationId: string;
      };
    }
  | {
      type: "error";
      payload: {
        message: string;
      };
    };
```

With:
```ts
export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        canvas: CanvasDocument;
        onlineUsers: string[];
      };
    }
  | {
      type: "user.joined";
      payload: {
        userId: string;
      };
    }
  | {
      type: "user.left";
      payload: {
        userId: string;
      };
    }
  | ElementOperation
  | {
      type: "operation.ack";
      payload: {
        operationId: string;
      };
    }
  | {
      type: "error";
      payload: {
        message: string;
      };
    };
```

> **Snapshot + Delta Pattern:** `room.joined` gives you the initial snapshot (`onlineUsers: ["user-123", "user-456"]`), and `user.joined` / `user.left` incrementally add/remove IDs from that array in React state.

---

## Step 6: Implement Ping/Pong Heartbeats

All three sub-steps happen inside `initializeWebSocket(server)` in [`backend/websocket/websocketServer.js`](websocket/websocketServer.js) (**lines 323–492**).

### Step 6.1 — Mark each connection alive and listen for `pong`

**Where to insert:** Inside `wss.on("connection", (ws, request) => { ... })`:
- Add `ws.isAlive = true;` right after `ws.room = null;` (**line 344**).
- Add the `ws.on("pong", ...)` listener right after `ws.on("close", ...)` (**line 477**) or `ws.on("error", ...)`.

```js
        ws.userId = userId;
        ws.room = null;
        ws.isAlive = true;

        console.log(`Connected: ${userId}`);
```

And alongside your socket event listeners (around **line 475**):
```js
        ws.on("pong", () => {
            ws.isAlive = true;
        });

        ws.on("close", () => {
            leaveRoom(ws);
        });
```

**Why:** You don't write any client-side code for `pong` — browsers automatically answer WebSocket `ping` control frames with `pong` frames at the protocol level.

---

### Step 6.2 — Add the server-wide heartbeat interval

**Where to insert:** Inside `initializeWebSocket(server)`, right after creating `const wss = new WebSocketServer({ ... });` (**after line 328**, *outside* `wss.on("connection", ...)`).

```js
    const wss = new WebSocketServer({
        server,
        path: "/ws",
        maxPayload: 1024 * 1024
    });

    const heartbeatInterval = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.isAlive) {
                // No pong arrived since the previous 30s tick — socket is dead.
                ws.terminate();
                continue;
            }

            ws.isAlive = false;
            ws.ping();
        }
    }, 30_000);
```

**Why one interval on `wss`, not one per connection?**
- Creating one `setInterval` per client leaks timers and wastes CPU if hundreds of sockets connect.
- `wss.clients` already maintains a `Set` of every connected socket across the server.
- Why `ws.terminate()` instead of `ws.close()`?
  `ws.close()` tries to perform a polite WebSocket close handshake over the network — which hangs if the client's laptop lost Wi-Fi. `ws.terminate()` immediately destroys the underlying TCP socket and emits `"close"` locally, which runs `leaveRoom(ws)`.

---

### Step 6.3 — Clean up the interval when `wss` closes

**Where to insert:** Inside `initializeWebSocket(server)`, right after `wss.on("error", ...)` (**after line 489**, before `return wss;`).

```js
    wss.on("close", () => {
        clearInterval(heartbeatInterval);
    });

    return wss;
```

**Why:** In [`backend/server.js`](server.js) (**line 31**), graceful shutdown (`SIGINT` / `SIGTERM`) calls `wss.close(...)`. Clearing `heartbeatInterval` inside `wss.on("close")` prevents Node from keeping the event loop alive or running timers after shutdown (and prevents leaked timers in automated tests!).

---

## Complete Before/After Placement Map in `websocketServer.js`

| Step | What | Exact Location |
|---|---|---|
| **4** | Update `leaveRoom(ws)` with `connectionsByUser` cleanup & `user.left` | Replace **lines 93–111** |
| **6.2** | Create `const heartbeatInterval = setInterval(..., 30_000)` | Insert right after **line 328** (outside `wss.on("connection")`) |
| **6.1a** | Initialize `ws.isAlive = true;` | Insert right after **line 344** |
| **6.1b** | Listen for `ws.on("pong", () => { ws.isAlive = true; })` | Insert right before **line 475** (`ws.on("close", ...)`) |
| **6.3** | Clear timer on `wss.on("close", () => clearInterval(heartbeatInterval))` | Insert right after **line 489** (before `return wss;`) |

---

## How to Test Your Implementation Yourself

1. **Syntax check**:
   ```bash
   node --check backend/websocket/websocketServer.js
   ```
2. **Multi-tab presence test (against your current single-owner `getRoom` check)**:
   - Start your backend (`cd backend && npm start`).
   - Open two or three connections as `user-123` (`ws://localhost:8001/ws?userId=user-123`) and send `room.join` for the same `documentId`:
     - When Tab 1 joins → `room.joined` has `onlineUsers: ["user-123"]`.
     - When Tab 2 joins → Tab 2's `room.joined` has `onlineUsers: ["user-123"]`, and Tab 1 does **not** receive `user.joined`.
     - Close Tab 1 → Tab 2 stays online (`room.connectionsByUser.get("user-123").size === 1`, room stays in `rooms`).
     - Close Tab 2 → `user-123` is removed from `room.connectionsByUser` (`user.left` would broadcast to any other users in the room) and `rooms` deletes the room once `saveQueue` finishes.
   - *(Note: Once you add multi-user document sharing/permissions to `getRoom` later, joining as `user-456` on the same document will also let you observe `user.joined` and `user.left` across different users.)*
3. **Heartbeat test (optional quick check)**:
   - Temporarily test with `3_000` ms instead of `30_000` ms (remember to switch back to `30_000`!), suppress `pong` on a raw socket or pause a test client, and confirm `ws.terminate()` triggers `leaveRoom()` and broadcasts `user.left`.
