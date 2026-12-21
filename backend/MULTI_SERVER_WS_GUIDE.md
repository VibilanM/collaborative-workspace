# Multi-Server WebSocket Synchronization Guide (Redis Pub/Sub)

In the previous module, you published `document:<id>` events to Redis and observed them in a separate script. Now you'll turn Redis into the **synchronization backbone** between **two live WebSocket servers** (`Server A` on port `8001` and `Server B` on port `8002`) so **Alice** on Server A and **Bob** on Server B collaborate on the same whiteboard in real time.

> **Bug Alert in Your Current `backend/config/redis.js` (Line 37):**
> Look at `disconnectRedis()` in [`backend/config/redis.js`](config/redis.js#L36-L42):
> ```js
> if (!publisher?.isOpen) {
>     await publisher.quit();
> ```
> Because of the `!`, if `publisher` is `null` or closed it throws `Cannot read properties of null (reading 'quit')`, and if `publisher` *is* open it skips closing! Remove the `!` (`if (publisher?.isOpen)`) while you update `redis.js` below.

---

## The Multi-Server Problem & Solution

```text
Alice (Browser) ──WS──▶ Server A (:8001)
                           ├─ 1. Save to MongoDB
                           ├─ 2. Update Server A's room.shapes & broadcast to Server A clients
                           └─ 3. PUBLISH "document:<id>" (tagged with SERVER_INSTANCE_ID)
                                      │
                                      ▼
                                 [ Redis ]
                                  /      \
             (ignored: same      /        \  (different instanceId!)
              instanceId)       ▼          ▼
                         Server A       Server B (:8002)
                                           ├─ 4. Update Server B's room.shapes (NO MongoDB write!)
                                           └─ 5. Broadcast to Server B clients ──WS──▶ Bob (Browser)
```

### Three Critical Engineering Rules You Need to Handle
1. **Prevent Echo Loops (`SERVER_INSTANCE_ID`):** Every server process generates a unique `SERVER_INSTANCE_ID` on startup and attaches it to every Redis message it publishes. When Redis echoes that message back to `Server A`, `Server A` ignores it; `Server B` processes it.
2. **Keep `Server B`'s In-Memory `room.shapes` Updated:** If Alice creates `rect-1` on `Server A` and `Server B` *only* forwards the packet to Bob without updating `Server B`'s `room.shapes` Map, then when Bob later tries to drag `rect-1`, `Server B`'s `applyOperation()` will throw `"Element does not exist"`!
3. **Never Double-Write to MongoDB:** `Server A` already wrote the operation to MongoDB before publishing to Redis. `Server B` only updates its local RAM (`room.shapes` + `room.processedOperations`) and broadcasts to `Server B`'s local WebSockets.

---

## Step 1 — Upgrade `backend/config/redis.js` (Publisher + Subscriber)

Because a Redis connection in **subscriber mode** cannot execute `PUBLISH`, `backend/config/redis.js` needs **two** clients: `publisher` and `subscriber` (easily created via `publisher.duplicate()`).

### What to add/update in [`backend/config/redis.js`](config/redis.js)
1. Generate a per-process ID at module load:
   ```js
   import { randomUUID } from "node:crypto";

   export const SERVER_INSTANCE_ID = randomUUID();
   ```
2. Maintain `let subscriber = null;` alongside `let publisher = null;`.
3. Inside `connectRedis()`:
   - Connect `publisher` as you already do.
   - Create `const subClient = client.duplicate();`, attach an `"error"` listener, `await subClient.connect();`, and store `subscriber = subClient;`.
4. Inside `publishDocumentUpdate(documentId, event)`:
   - Automatically inject `instanceId: SERVER_INSTANCE_ID` into the JSON payload so callers don't forget:
     ```js
     const payload = JSON.stringify({
         documentId,
         instanceId: SERVER_INSTANCE_ID,
         publishedAt: new Date().toISOString(),
         ...event
     });
     ```
5. Add `subscribeToDocumentUpdates(onEvent)`:
   ```js
   export async function subscribeToDocumentUpdates(onEvent) {
       if (!subscriber?.isOpen) {
           throw new Error("Redis subscriber is not connected");
       }

       await subscriber.pSubscribe("document:*", (rawMessage, channel) => {
           try {
               const event = JSON.parse(rawMessage);
               onEvent(event, channel);
           } catch (err) {
               console.error("Invalid Redis event payload:", err.message);
           }
       });
   }
   ```
6. Fix `disconnectRedis()` (removing the `!` bug!) to close **both** `subscriber` and `publisher`:
   ```js
   export async function disconnectRedis() {
       if (subscriber?.isOpen) {
           await subscriber.quit();
           subscriber = null;
       }
       if (publisher?.isOpen) {
           await publisher.quit();
           publisher = null;
       }
       console.log("Redis connections closed");
   }
   ```

> **Think:** Why is `disconnectRedis()` important in `server.js`? Look at [`backend/server.js`](server.js#L32-L41) — on `Ctrl+C`, `shutdown()` calls `await disconnectRedis()`. If `subscriber` wasn't closed too, Node could hang waiting on an open Redis socket.

---

## Step 2 — Route Incoming Redis Events to Local Rooms (`websocketServer.js`)

Open [`backend/websocket/websocketServer.js`](websocket/websocketServer.js).

### 2.1 Import `SERVER_INSTANCE_ID` & `subscribeToDocumentUpdates` (line 3)
```js
import {
    SERVER_INSTANCE_ID,
    publishDocumentUpdate,
    subscribeToDocumentUpdates
} from "../config/redis.js";
```

### 2.2 Write `handleRemoteDocumentEvent(event)`
Place this helper right after `processOperation(...)` (**around line 385**):

```js
function handleRemoteDocumentEvent(event) {
    // 1. Ignore events that this server instance itself published
    if (!event || event.instanceId === SERVER_INSTANCE_ID) {
        return;
    }

    // 2. Check if this server even has a room open for this document
    const room = rooms.get(event.documentId);
    if (!room || room.clients.size === 0) {
        return;
    }

    // 3. Ephemeral cursor moves don't touch room.shapes or saveQueue
    if (event.type === "cursor.moved") {
        broadcastToRoom(room, {
            type: "cursor.moved",
            payload: event.payload
        });
        return;
    }

    // 4. Canvas operations: serialize through room.saveQueue so RAM stays ordered!
    if (
        event.type === "element.created" ||
        event.type === "element.updated" ||
        event.type === "element.deleted"
    ) {
        room.saveQueue = room.saveQueue
            .catch(() => {})
            .then(() => {
                if (room.processedOperations.has(event.operationId)) {
                    return;
                }

                room.shapes = applyOperation(room.shapes, event);
                room.processedOperations.add(event.operationId);

                broadcastToRoom(room, {
                    type: event.type,
                    operationId: event.operationId,
                    payload: event.payload
                });
            })
            .catch((err) => {
                console.error("Failed to apply remote operation:", err.message);
            });
    }
}
```

#### Why chain remote operations onto `room.saveQueue`?
Suppose Bob on `Server B` just sent a local `element.updated` (currently awaiting MongoDB inside `processOperation`) at the exact millisecond Redis delivers an `element.created` from `Server A`.
- If `handleRemoteDocumentEvent` mutated `room.shapes` immediately while `processOperation` was awaiting `Document.updateOne`, `processOperation`'s `room.shapes = nextShapes` on line 353 would **overwrite** Alice's newly arrived shape!
- Chaining onto `room.saveQueue` guarantees local operations and remote Redis operations apply strictly one after another in memory.

#### Why is `if (!room || room.clients.size === 0) return;` safe?
If nobody is currently connected to `documentId` on `Server B`, `Server B` doesn't need to hold that board in RAM. Whenever someone later joins `documentId` on `Server B`, `getRoom()` loads the full up-to-date canvas directly from MongoDB!

### 2.3 Also publish `cursor.moved` across servers (optional, recommended!)
In `cursor.move` (**lines 545–571** of `websocketServer.js`), right after `broadcastToRoom(...)`, also publish to Redis (non-blocking — don't stall cursor latency awaiting Redis if you don't need to, just `.catch(...)`):
```js
publishDocumentUpdate(ws.room.documentId, {
    source: "websocket",
    type: "cursor.moved",
    payload: {
        userId: ws.userId,
        x,
        y
    }
}).catch((err) => {
    console.error("Failed to publish cursor to Redis:", err.message);
});
```
Now Alice on `8001` and Bob on `8002` will see each other's **live cursors** across servers too!

### 2.4 Subscribe on server startup
Where should `subscribeToDocumentUpdates(handleRemoteDocumentEvent)` be called?
- Option A: Export `handleRemoteDocumentEvent` (or `startWebSocketSync()`) from `websocketServer.js`, and call `await subscribeToDocumentUpdates(handleRemoteDocumentEvent)` in [`backend/server.js`](server.js) right after `await connectRedis();` (**line 15**, *before* `server.listen(PORT)`!).
- Calling it *before* `server.listen(PORT)` ensures the server never accepts a WebSocket client before its Redis subscription is ready!

*(And notice: `tests/document.tests.js` only imports `app.js`, not `server.js`, so unit tests still run cleanly without needing Redis!)*

---

## Step 3 — Let Frontend Tabs Connect to Different Server Ports

Open [`frontend/src/api/websocket.ts`](../frontend/src/api/websocket.ts). Currently it uses:
```ts
const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:8001/ws";
```

Update `createSocket` so a browser tab can override the WebSocket server via `?wsUrl=...` (or `?wsPort=...`):
```ts
export function createSocket(documentId: string, userId = getCurrentUserId()) {
    const params = new URLSearchParams(window.location.search);
    const wsPort = params.get("wsPort");
    const wsUrl =
        params.get("wsUrl") ||
        (wsPort ? `ws://localhost:${wsPort}/ws` : WS_URL);

    const socket = new WebSocket(
        `${wsUrl}?userId=${encodeURIComponent(userId)}`
    );
    ...
```

> **Security note (good to remember):** Letting a URL parameter change the WebSocket endpoint is strictly a local dev testing convenience for running `:8001` and `:8002` side by side. In production, a single origin behind a load balancer (like Nginx) routes `/ws` to whichever backend instance is available.

---

## Step 4 — Test Alice on Server A (:8001) & Bob on Server B (:8002)

1. **Ensure Redis is running:**
   ```bash
   cd backend && docker compose up -d
   docker compose exec redis redis-cli ping   # PONG
   ```
2. **Start Server A on port `8001` (Terminal 1):**
   ```bash
   cd backend
   PORT=8001 npm start
   ```
3. **Start Server B on port `8002` (Terminal 2):**
   ```bash
   cd backend
   PORT=8002 npm start
   ```
   Confirm **both** terminals log `Redis publisher connected` and `HTTP server running on port ...`.
4. **Ensure your test document is shared between `user-123` and `user-456`** (if not already shared):
   ```bash
   curl -X POST http://localhost:8001/documents/<YOUR_DOCUMENT_ID>/collaborators \
     -H "Content-Type: application/json" \
     -H "x-user-id: user-123" \
     -d '{"userId": "user-456"}'
   ```
5. **Open two browser tabs:**
   - **Tab 1 (Alice → Server A `:8001`):**
     `http://localhost:5173/?userId=user-123&documentId=<YOUR_DOCUMENT_ID>`
   - **Tab 2 (Bob → Server B `:8002`):**
     `http://localhost:5173/?userId=user-456&documentId=<YOUR_DOCUMENT_ID>&wsPort=8002`

### What to verify ("Done When")
- **Draw on Server A, observe on Server B:** Alice draws a rectangle/circle/diamond on `:8001`; Bob sees it appear immediately on `:8002`.
- **Edit across servers (proves `Server B`'s `room.shapes` updated):** Bob drags or deletes the shape Alice just created; Alice sees it move/disappear on `:8001`, and refreshing either tab loads the updated shape from MongoDB!
- **Cursor across servers:** Move Alice's mouse on `:8001`; Bob sees Alice's live labeled cursor on `:8002` (and vice versa).
- **No echo loop:** Alice does *not* receive duplicate copies of her own shape operations or her own cursor.
