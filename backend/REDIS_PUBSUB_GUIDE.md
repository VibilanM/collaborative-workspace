# Redis Pub/Sub Integration & Experimentation Guide

This guide walks you through **learning and implementing** Redis Pub/Sub in your collaborative workspace across all 6 steps:

1. Run Redis locally
2. Build a minimal standalone publisher and subscriber
3. Publish a test event and observe it in a second Node.js process
4. Publish real `document-update` events from your backend
5. Subscribe to those events from an independent Node.js observer process
6. Observe and understand what happens when a subscriber is offline

---

## Why Redis Pub/Sub Matters for This App

Right now, your WebSocket server stores `rooms` in **one Node process's RAM** (`const rooms = new Map()` in `websocketServer.js`).

What happens if you later run **two backend servers** (`Server A` on `:8001` and `Server B` on `:8002`) behind a load balancer?
- User 1 is connected to `Server A`.
- User 2 is connected to `Server B`.
- `Server A` cannot call `broadcastToRoom` on `Server B`'s sockets directly — they live in separate processes!

**Redis Pub/Sub** solves this with a shared message bus:

```text
Server A (User 1 draws) ──PUBLISH "document:<id>"──▶ [ Redis Broker ] ──message──▶ Server B (notifies User 2)
                                                           │
                                                           └──message──▶ Independent Worker / Logger Process
```

Neither process needs to know the other's IP, port, or HTTP URL.

---

## Step 1 — Run Redis Locally

Neither `redis-server` nor `redis-cli` is installed natively on your Mac yet, **and** you already have Docker installed and an empty [`backend/docker-compose.yml`](docker-compose.yml). Pick either option below:

### Option A — Docker (Recommended, uses `backend/docker-compose.yml`)
Put this into [`backend/docker-compose.yml`](docker-compose.yml):

```yaml
services:
  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
```

Start Redis in the background and verify it responds:
```bash
cd backend
docker compose up -d
docker compose exec redis redis-cli ping
# Expected output: PONG
```

### Option B — Homebrew (Native macOS service)
```bash
brew install redis
brew services start redis
redis-cli ping
# Expected output: PONG
```

### Add the Redis config & Node client
1. Add `REDIS_URL` to [`backend/.env`](.env) (and [`backend/.env.example`](.env.example)):
   ```env
   REDIS_URL=redis://localhost:6379
   ```
2. Install the official `redis` package in `backend`:
   ```bash
   npm install redis --workspace=backend
   ```

---

## Step 2 & Step 3 — Minimal Publisher & Subscriber (Two Processes)

Before wiring Redis into your whiteboard backend, build two tiny standalone scripts so you can see cross-process communication directly.

> **Key Redis Rule — Two Separate Connections:**
> Once a Redis connection calls `.subscribe(...)` or `.pSubscribe(...)`, Redis puts that TCP connection into **subscriber mode** — it can no longer run `PUBLISH`, `GET`, `SET`, etc. Always use **one client for publishing** and **a separate client for subscribing**.

### 2.1 Create `backend/scripts/testSubscriber.js`
```js
import { createClient } from "redis";

const subscriber = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

subscriber.on("error", (err) => {
    console.error("Redis subscriber error:", err.message);
});

await subscriber.connect();
console.log("Subscriber connected. Waiting for messages on 'test:channel'...");

await subscriber.subscribe("test:channel", (rawMessage, channel) => {
    const parsed = JSON.parse(rawMessage);
    console.log(`[${channel}] Received:`, parsed);
});
```

### 2.2 Create `backend/scripts/testPublisher.js`
```js
import { createClient } from "redis";

const publisher = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

publisher.on("error", (err) => {
    console.error("Redis publisher error:", err.message);
});

await publisher.connect();

const event = {
    type: "test.ping",
    text: "Hello across processes!",
    sentAt: new Date().toISOString()
};

// PUBLISH returns how many active subscribers received the message
const receiverCount = await publisher.publish(
    "test:channel",
    JSON.stringify(event)
);

console.log(`Published test event. Active subscribers reached: ${receiverCount}`);
await publisher.quit();
```

### 3.1 Run the experiment
Open **two terminals** inside `backend/`:
- **Terminal 1 (stays running):**
  ```bash
  node scripts/testSubscriber.js
  ```
- **Terminal 2 (runs once and exits):**
  ```bash
  node scripts/testPublisher.js
  ```

Observe:
- Terminal 2 prints `Active subscribers reached: 1`.
- Terminal 1 prints `[test:channel] Received: { type: 'test.ping', ... }`.
- Neither script starts an HTTP server or calls the other's port.

> **Check your understanding:** Why did we wrap `event` in `JSON.stringify(...)`? Because Redis Pub/Sub payloads are plain strings/bytes — it doesn't transmit JavaScript objects natively.

---

## Step 4 — Publish `document-update` Events from Your Backend

Now let's connect Redis publishing to real whiteboard updates in your Express + WebSocket server.

### 4.1 Create a shared Redis module: `backend/config/redis.js`
Keep Redis lifecycle management in one place (just like [`backend/config/database.js`](config/database.js)):

```js
import { createClient } from "redis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

let publisher = null;

export async function connectRedis() {
    if (publisher?.isOpen) return publisher;

    const client = createClient({ url: REDIS_URL });

    client.on("error", (error) => {
        console.error("Redis publisher error:", error.message);
    });

    await client.connect();
    publisher = client;
    console.log("Redis publisher connected");
    return publisher;
}

export async function publishDocumentUpdate(documentId, event) {
    if (!publisher?.isOpen) {
        return 0;
    }

    const channel = `document:${documentId}`;
    const payload = JSON.stringify({
        documentId,
        publishedAt: new Date().toISOString(),
        ...event
    });

    return publisher.publish(channel, payload);
}

export async function disconnectRedis() {
    if (publisher?.isOpen) {
        await publisher.quit();
        publisher = null;
        console.log("Redis publisher disconnected");
    }
}
```

**Notice two design choices here:**
1. **Channel per document (`document:<documentId>`):** Later, when Server B only cares about documents currently open on Server B, it can subscribe specifically to `document:<id>` instead of receiving traffic for every board in the system.
2. **Non-fatal guard (`if (!publisher?.isOpen) return 0`):** Notice we should also wrap calls to `publishDocumentUpdate` in `try/catch` (or `.catch(...)`) inside controllers/WebSockets so a temporary Redis outage never crashes a MongoDB save — and [`tests/document.tests.js`](../tests/document.tests.js) (which imports `app.js` without booting `server.js`) continues to pass with zero Redis dependency!

### 4.2 Connect & shut down Redis in [`backend/server.js`](server.js)
1. Import `{ connectRedis, disconnectRedis }` from `"./config/redis.js"` at the top of `server.js`.
2. Inside `startServer()` right after `await connectDB();` (**line 13**), call:
   ```js
   await connectRedis();
   ```
3. Inside `shutdown()` right after `await mongoose.default.disconnect();` (**line 35**), call:
   ```js
   await disconnectRedis();
   ```

### 4.3 Publish on WebSocket shape operations in [`backend/websocket/websocketServer.js`](websocket/websocketServer.js)
Look inside `processOperation(room, ws, message)` (**lines 288–343**):
- Lines 303–318 write to MongoDB (`Document.updateOne`).
- Line 330 broadcasts to local room sockets (`broadcastToRoom`).
- Right after line 330 (only *after* MongoDB confirmed the write!), publish to Redis:

```js
        try {
            await publishDocumentUpdate(room.documentId, {
                source: "websocket",
                userId: ws.userId,
                type: message.type,
                operationId: message.operationId,
                payload: message.payload
            });
        } catch (err) {
            console.error("Failed to publish WebSocket event to Redis:", err.message);
        }
```

> **Question to think about:** Why do we publish *after* `Document.updateOne` succeeds instead of *before*? Because if MongoDB rejects the write or fails, publishing beforehand would announce a change that wasn't actually persisted!

### 4.4 Publish on REST canvas/document updates too
- In [`backend/controllers/canvasControllers.js`](controllers/canvasControllers.js) (**after line 36**, once `if (!document)` is checked):
  ```js
  try {
      await publishDocumentUpdate(document._id.toString(), {
          source: "rest",
          userId: req.user.id,
          type: "canvas.saved",
          payload: {
              shapesCount: document.canvas?.shapes?.length ?? 0,
              updatedAt: document.updatedAt
          }
      });
  } catch (err) {
      console.error("Failed to publish canvas.saved to Redis:", err.message);
  }
  ```
- *(Optional)* Do the same in `renameDocument` in [`backend/controllers/documentControllers.js`](controllers/documentControllers.js) (**after line 84**) with `type: "document.renamed"`.

---

## Step 5 — Subscribe from a Separate Node.js Process

Now build an independent observer process that listens to **all** document channels at once using Redis **pattern subscription** (`pSubscribe`):

### Create `backend/scripts/documentObserver.js`
```js
import { createClient } from "redis";

const subscriber = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

subscriber.on("error", (err) => {
    console.error("Observer Redis error:", err.message);
});

await subscriber.connect();
console.log("Document observer listening on pattern 'document:*'...");

await subscriber.pSubscribe("document:*", (rawMessage, channel) => {
    const event = JSON.parse(rawMessage);
    console.log(
        `\n[${event.publishedAt}] ${channel} | source=${event.source} | type=${event.type}`
    );
    console.log(JSON.stringify(event.payload, null, 2));
});

process.on("SIGINT", async () => {
    await subscriber.quit();
    process.exit(0);
});
```

### Try it live!
1. **Terminal 1:** Start your backend (`cd backend && npm start`) — confirm it logs `Redis publisher connected`.
2. **Terminal 2:** Start the observer (`cd backend && node scripts/documentObserver.js`).
3. **Browser / curl:**
   - Draw or move shapes in the whiteboard (`http://localhost:5173/`).
   - Or send a REST request (`PATCH http://localhost:8001/documents/<id>/canvas`).
4. Watch Terminal 2 print every `element.created`, `element.updated`, `element.deleted`, and `canvas.saved` event in real time!

---

## Step 6 — Experiment: What Happens When a Subscriber Is Offline?

Run this exact experiment to see Redis Pub/Sub's most important property firsthand:

1. In **Terminal 2**, press `Ctrl+C` to stop `documentObserver.js`.
2. While the observer is offline, draw **2 new shapes** on the whiteboard (or run `node scripts/testPublisher.js` with `test:channel` stopped — notice `Active subscribers reached: 0`!).
3. Restart `node scripts/documentObserver.js` in **Terminal 2**.
4. Wait and watch.

### What you will observe
- The 2 events published while the observer was offline **never appear**.
- Only *new* events published *after* the observer re-subscribed are received.

### Why this happens (and what it means for your architecture)
Redis Pub/Sub is **fire-and-forget**:
- Redis does **not** store a backlog, disk log, or per-consumer queue for `PUBLISH`.
- If a subscriber is disconnected (even for 200 ms during a restart or network blip), messages sent during that gap are permanently dropped for that subscriber.

**Connect the dots across your modules:**
- That is **why** your frontend reconnect flow (Module 7) cannot rely purely on live WebSocket/Redis messages — on reconnect, it **must** re-fetch/rejoin from **MongoDB** (the durable source of truth) to recover missed changes, while Redis Pub/Sub handles **low-latency live fan-out** for connected servers.
- *(Looking ahead)* When you need **guaranteed delivery / replay** across offline consumers (for audit logs, async webhooks, or email jobs), you use **Redis Streams** (`XADD` / `XREADGROUP`) or a queue like BullMQ instead of `PUBLISH` / `SUBSCRIBE`.

---

## Completion Checklist ("Done When")

- [ ] Redis running locally (`redis-cli ping` → `PONG`)
- [ ] `testPublisher.js` and `testSubscriber.js` exchange a test event across two separate Node processes
- [ ] Backend connects to Redis on boot and closes Redis cleanly on `SIGINT` / `SIGTERM`
- [ ] Drawing/updating/deleting in the whiteboard (and REST `PATCH /canvas`) publishes `document-update` events observed in `documentObserver.js`
- [ ] Verified what happens when `documentObserver.js` is stopped during edits and restarted (missed events are not replayed; `publish()` returns `0` when 0 subscribers are connected)
