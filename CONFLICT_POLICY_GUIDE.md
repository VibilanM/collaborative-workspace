# Server-Authoritative Ordering & Conflict Policy — Step-by-Step Guide

This guide builds directly on your current files and gives you **exact before/after code blocks** and **line numbers** so you can implement everything yourself and understand *why* each piece exists.

---

## What You Already Have vs. What This Module Adds

You already built several core foundations in the previous module:
- **Server ordering (`room.saveQueue`):** Serializes operations in a room so concurrent edits never interleave.
- **Monotonic document versions (`document.version`, `room.version`):** Increments `1, 2, 3, ...` on every accepted change.
- **Duplicate `operationId` handling (`room.processedOperations`):** Safely re-acknowledges retries without re-applying them.

**What is still missing right now?**
If Alice and Bob both drag the **same rectangle** at the same time:
1. Alice sends `element.updated` -> server saves it (`v6`).
2. Bob's `element.updated` arrives 10ms later -> server doesn't know Bob started from `v5`, so it **blindly overwrites Alice's edit** (`v7`).
3. If Alice *deletes* a shape (`v6`) while Bob drags it (`v5`), the server rejects Bob's update with `"Element does not exist"`, **but Bob's browser keeps showing the phantom shape** because the frontend only auto-recovered when the error message included `"conflict"`.

### Our Explicit Conflict Policy (**Server-Authoritative Per-Shape First-Writer-Wins**)
1. Clients send **`baseVersion`** (the document version they were looking at when they made the edit).
2. The server tracks the **last modified version per shape** (`room.shapeVersions`).
3. **Different shapes edited concurrently:** Suppose `R1` and `C1` are both at `v<=5`. Alice edits `R1` (`baseVersion: 5`) -> **accepted (`v6`)**. Bob edits `C1` (`baseVersion: 5`) -> `C1`'s version is still `<= 5` -> **accepted (`v7`)**! Neither blocks the other.
4. **Same shape edited concurrently:** Alice (`baseVersion: 5`) and Bob (`baseVersion: 5`) both edit `R1`. `room.saveQueue` orders Alice first -> **Alice wins** (`R1` becomes `v6`). Bob's operation runs next -> `R1`'s version (`6`) > Bob's `baseVersion` (`5`) -> **server rejects Bob's stale update** and **Bob's frontend recovers the `v6` snapshot**.
5. **Duplicate `operationId`:** Checked *before* conflict detection -> returns `operation.ack` with the original `version`.

---

## Step 1 — Validate `baseVersion` and Track Per-Shape Versions on the Server

**File:** [`backend/websocket/websocketServer.js`](backend/websocket/websocketServer.js)

### 1.1 Store `shapeVersions` on each room in `getRoom()` (Lines 98–114)

#### Before (Lines 98–114)
```js
        const room = {
            documentId,
            ownerId: document.ownerId,
            version: document.version ?? 0,
            collaborators: new Set(document.collaborators || []),
            clients: new Set(),
            connectionsByUser: new Map(),
            shapes: new Map(
                (document.canvas?.shapes || []).map(
                    shape => [shape.id, shape]
                )
            ),
            processedOperations: new Map(),
            saveQueue: Promise.resolve()
        };
```

#### After (add `shapeVersions`)
```js
        const room = {
            documentId,
            ownerId: document.ownerId,
            version: document.version ?? 0,
            collaborators: new Set(document.collaborators || []),
            clients: new Set(),
            connectionsByUser: new Map(),
            shapes: new Map(
                (document.canvas?.shapes || []).map(
                    shape => [shape.id, shape]
                )
            ),
            shapeVersions: new Map(
                (document.canvas?.shapes || []).map(shape => [
                    shape.id,
                    typeof shape.version === "number" ? shape.version : 0
                ])
            ),
            processedOperations: new Map(),
            saveQueue: Promise.resolve()
        };
```

**Why:** Storing `version` inside each persisted shape in MongoDB (and caching `shapeId -> version` in `room.shapeVersions`) survives both Redis multi-server sync and server restarts. Legacy shapes without `shape.version` safely start at `0`.

---

### 1.2 Validate `baseVersion` inside `validateOperation()` (Lines 223–253)

#### Before (Lines 223–253)
```js
function validateOperation(message) {
    if (
        !message ||
        typeof message !== "object" ||
        typeof message.operationId !== "string" ||
        message.operationId.length < 1 ||
        message.operationId.length > 128 ||
        !message.payload ||
        typeof message.payload !== "object"
    ) {
        return false;
    }

    if (message.type === "element.created") {
        return isValidShape(message.payload.element);
    }
```

#### After (reject non-integer or negative `baseVersion`)
```js
function validateOperation(message) {
    if (
        !message ||
        typeof message !== "object" ||
        typeof message.operationId !== "string" ||
        message.operationId.length < 1 ||
        message.operationId.length > 128 ||
        !message.payload ||
        typeof message.payload !== "object"
    ) {
        return false;
    }

    if (
        message.baseVersion !== undefined &&
        (!Number.isInteger(message.baseVersion) || message.baseVersion < 0)
    ) {
        return false;
    }

    if (message.type === "element.created") {
        return isValidShape(message.payload.element);
    }
```

**Why:** `baseVersion` is optional for backwards compatibility with raw test messages, but whenever sent, it must be a valid non-negative integer (`0, 1, 2, ...`).

---

### 1.3 Stamp `version` on Modified Shapes in `applyOperation()` (Lines 272–320)

#### Before (Lines 272–320)
```js
function applyOperation(shapes, message) {
    const nextShapes = new Map(shapes);

    switch (message.type) {
        case "element.created": {
            const element = message.payload.element;

            if (nextShapes.has(element.id)) {
                throw new Error("Element already exists");
            }

            nextShapes.set(element.id, element);
            break;
        }

        case "element.updated": {
            const element = message.payload.element;

            if (!nextShapes.has(element.id)) {
                throw new Error("Element does not exist");
            }

            nextShapes.set(element.id, element);
            break;
        }

        case "element.deleted": {
            const elementId = message.payload.elementId;

            if (!nextShapes.has(elementId)) {
                throw new Error("Element does not exist");
            }

            nextShapes.delete(elementId);
            break;
        }
    }

    return nextShapes;
}
```

#### After (add optional `version` parameter and stamp `version` onto `element`)
```js
function applyOperation(shapes, message, version) {
    const nextShapes = new Map(shapes);

    switch (message.type) {
        case "element.created": {
            const element = typeof version === "number"
                ? { ...message.payload.element, version }
                : message.payload.element;

            if (nextShapes.has(element.id)) {
                throw new Error("Element already exists");
            }

            nextShapes.set(element.id, element);
            break;
        }

        case "element.updated": {
            const element = typeof version === "number"
                ? { ...message.payload.element, version }
                : message.payload.element;

            if (!nextShapes.has(element.id)) {
                throw new Error("Element does not exist");
            }

            nextShapes.set(element.id, element);
            break;
        }

        case "element.deleted": {
            const elementId = message.payload.elementId;

            if (!nextShapes.has(elementId)) {
                throw new Error("Element does not exist");
            }

            nextShapes.delete(elementId);
            break;
        }
    }

    return nextShapes;
}
```

---

### 1.4 Check Stale Shape Updates & Update `shapeVersions` in `processOperation()` (Lines 322–415)

Notice the exact order inside `room.saveQueue`:
1. **Duplicate check (`room.processedOperations`)** -> return `operation.ack` immediately.
2. **Stale check (`message.baseVersion < currentShapeVersion`)** -> log `"stale_rejected"` and throw conflict error.
3. **Apply operation (`applyOperation(room.shapes, message, nextVersion)`)** -> validates shape existence.
4. **MongoDB atomic CAS update (`Document.updateOne`)** -> persists new `canvas.shapes` and `version: nextVersion` (and rebuilds `room.shapeVersions` on conflict).
5. **Commit in-memory state (`room.version`, `room.shapes`, `room.shapeVersions`)**.

#### Before (Lines 341–415)
```js
        let nextShapes;
        try {
            nextShapes = applyOperation(room.shapes, message);
        }
        catch(err) {
            logSyncEvent("rejected", {
                documentId: room.documentId,
                operationId: message.operationId,
                type: message.type,
                userId: ws.userId,
                reason: err.message
            });
            throw err;
        }

        const nextVersion = room.version + 1;
        const versionFilter = room.version === 0
            ? { $or: [{ version: 0 }, { version: { $exists: false } }, { version: null }] }
            : { version: room.version };

        const result = await Document.updateOne(
            {
                _id: room.documentId,
                ownerId: room.ownerId,
                ...versionFilter
            },
            {
                $set: {
                    "canvas.version": 1,
                    "canvas.shapes": [...nextShapes.values()],
                    version: nextVersion
                }
            }
        );

        if (result.matchedCount !== 1) {
            const expectedRoomVersion = room.version;
            const latest = await Document.findById(room.documentId);
            if (latest) {
                room.version = latest.version ?? 0;
                room.shapes = new Map((latest.canvas?.shapes || []).map(shape => [shape.id, shape]));
            }
            logSyncEvent("rejected", {
                documentId: room.documentId,
                operationId: message.operationId,
                userId: ws.userId,
                reason: "version_conflict_or_missing_document",
                expectedRoomVersion
            });
            throw new Error("Document version conflict; please resync");
        }

        room.version = nextVersion;
        room.shapes = nextShapes;

        room.processedOperations.set(message.operationId, nextVersion);
```

#### After
```js
        const targetShapeId =
            message.type === "element.deleted"
                ? message.payload.elementId
                : message.payload.element.id;

        if (
            (message.type === "element.updated" || message.type === "element.deleted") &&
            typeof message.baseVersion === "number"
        ) {
            const currentShapeVersion = room.shapeVersions.get(targetShapeId) ?? 0;
            if (message.baseVersion < currentShapeVersion) {
                logSyncEvent("stale_rejected", {
                    documentId: room.documentId,
                    operationId: message.operationId,
                    type: message.type,
                    shapeId: targetShapeId,
                    baseVersion: message.baseVersion,
                    currentShapeVersion,
                    userId: ws.userId
                });
                throw new Error(
                    "Shape conflict: shape was modified at a newer version; please resync"
                );
            }
        }

        const nextVersion = room.version + 1;

        let nextShapes;
        try {
            nextShapes = applyOperation(room.shapes, message, nextVersion);
        }
        catch(err) {
            logSyncEvent("rejected", {
                documentId: room.documentId,
                operationId: message.operationId,
                type: message.type,
                userId: ws.userId,
                reason: err.message
            });
            throw err;
        }

        const versionFilter = room.version === 0
            ? { $or: [{ version: 0 }, { version: { $exists: false } }, { version: null }] }
            : { version: room.version };

        const result = await Document.updateOne(
            {
                _id: room.documentId,
                ownerId: room.ownerId,
                ...versionFilter
            },
            {
                $set: {
                    "canvas.version": 1,
                    "canvas.shapes": [...nextShapes.values()],
                    version: nextVersion
                }
            }
        );

        if (result.matchedCount !== 1) {
            const expectedRoomVersion = room.version;
            const latest = await Document.findById(room.documentId);
            if (latest) {
                const latestShapes = latest.canvas?.shapes || [];
                room.version = latest.version ?? 0;
                room.shapes = new Map(latestShapes.map(shape => [shape.id, shape]));
                room.shapeVersions = new Map(
                    latestShapes.map(shape => [
                        shape.id,
                        typeof shape.version === "number" ? shape.version : 0
                    ])
                );
            }
            logSyncEvent("rejected", {
                documentId: room.documentId,
                operationId: message.operationId,
                userId: ws.userId,
                reason: "version_conflict_or_missing_document",
                expectedRoomVersion
            });
            throw new Error("Document version conflict; please resync");
        }

        room.version = nextVersion;
        room.shapes = nextShapes;
        if (message.type === "element.deleted") {
            room.shapeVersions.delete(targetShapeId);
        } else {
            room.shapeVersions.set(targetShapeId, nextVersion);
        }

        room.processedOperations.set(message.operationId, nextVersion);
```

---

### 1.5 Keep `room.shapeVersions` Updated in `handleRemoteDocumentEvent()` (Lines 505–545)

When another server instance sends an operation over Redis Pub/Sub, this server must also update `room.shapeVersions` so stale checks work across servers.

#### Before (Lines 510–545)
```js
                    const latest = await Document.findById(room.documentId);
                    if (!latest) return;

                    room.version = latest.version ?? 0;
                    room.shapes = new Map((latest.canvas?.shapes || []).map(shape => [shape.id, shape]));
...
                room.shapes = applyOperation(room.shapes, event);
                if (typeof event.version === "number") {
                    room.version = event.version;
                }
                room.processedOperations.set(event.operationId, room.version);
```

#### After
```js
                    const latest = await Document.findById(room.documentId);
                    if (!latest) return;

                    const latestShapes = latest.canvas?.shapes || [];
                    room.version = latest.version ?? 0;
                    room.shapes = new Map(latestShapes.map(shape => [shape.id, shape]));
                    room.shapeVersions = new Map(
                        latestShapes.map(shape => [
                            shape.id,
                            typeof shape.version === "number" ? shape.version : 0
                        ])
                    );
...
                room.shapes = applyOperation(room.shapes, event, event.version);
                if (typeof event.version === "number") {
                    room.version = event.version;
                }
                if (event.type === "element.deleted") {
                    room.shapeVersions.delete(event.payload.elementId);
                } else if (typeof event.version === "number") {
                    room.shapeVersions.set(event.payload.element.id, event.version);
                }
                room.processedOperations.set(event.operationId, room.version);
```

---

## Step 2 — Send `baseVersion` and Recover Cleanly on Conflict in Frontend

### 2.1 Add `baseVersion?: number` to `ElementOperation`

**File:** [`frontend/src/types.ts`](frontend/src/types.ts) (Lines 122–129)

#### Before
```ts
export type ElementOperation = {
  type: OperationType;
  operationId: string;
  version?: number;
  payload:
    | { element: Shape }
    | { elementId: string };
};
```

#### After
```ts
export type ElementOperation = {
  type: OperationType;
  operationId: string;
  baseVersion?: number;
  version?: number;
  payload:
    | { element: Shape }
    | { elementId: string };
};
```

---

### 2.2 Attach `baseVersion` in `sendOperation()`

**File:** [`frontend/src/App.tsx`](frontend/src/App.tsx) (Lines 185–202)

#### Before
```tsx
      const message: ElementOperation = {
        ...operation,
        operationId: crypto.randomUUID(),
      };

      socket.send(JSON.stringify(message));
```

#### After
```tsx
      const message: ElementOperation = {
        ...operation,
        operationId: crypto.randomUUID(),
        baseVersion: docVersionRef.current,
      };

      socket.send(JSON.stringify(message));
```

**Why:** Now every edit tells the server exactly which document version the user saw before drawing, moving, or deleting that shape.

---

### 2.3 Recover from Snapshot on Stale/Deleted Rejections in `handleServerMessage()`

**File:** [`frontend/src/App.tsx`](frontend/src/App.tsx) (Lines 540–550)

#### Before
```tsx
      case "error": {
        console.error("Server rejected operation:", message.payload.message);
        setWsMessage(message.payload.message);
        if (message.payload.message.toLowerCase().includes("conflict")) {
          void recoverFromSnapshot();
        }
        return;
      }
```

#### After
```tsx
      case "error": {
        console.error("Server rejected operation:", message.payload.message);
        setWsMessage(message.payload.message);
        const lower = message.payload.message.toLowerCase();
        if (
          lower.includes("conflict") ||
          lower.includes("stale") ||
          lower.includes("does not exist")
        ) {
          void recoverFromSnapshot();
        }
        return;
      }
```

**Why:** Because your React UI draws optimistically before sending over WebSocket, any rejection (`conflict`, `stale`, or editing a shape that another user just deleted) fetches the authoritative MongoDB snapshot so the losing client doesn't keep stale local state.

---

## Step 3 — Document the Conflict Policy and Its Limitations

Create a new file at [`CONFLICT_POLICY.md`](CONFLICT_POLICY.md) in the project root with this documentation:

```markdown
# Collaborative Whiteboard Conflict Policy

## Architecture: Server-Authoritative Ordering
This workspace uses a **server-authoritative** model rather than a peer-to-peer CRDT.
- Every document operation (`element.created`, `element.updated`, `element.deleted`) is serialized per document room via `room.saveQueue` and persisted with an optimistic MongoDB version filter (`version`).
- Each accepted operation assigns a strictly monotonic **document version** (`1, 2, 3, ...`) and records that version on the affected shape (`shape.version` and `room.shapeVersions`).

## Explicit Conflict Rules

| Scenario | Behavior | Resulting State |
| :--- | :--- | :--- |
| **Concurrent edits to DIFFERENT shapes** (Alice edits `R1` from `v5`; Bob edits `C1` from `v5`) | `R1` becomes `v6`. When Bob's edit to `C1` runs, `C1`'s last modified version is still `<= 5`, so Bob's edit also succeeds (`v7`). | **Both edits are preserved.** |
| **Concurrent edits to the SAME shape** (Alice and Bob both move `R1` starting from `v5`) | First operation processed by `room.saveQueue` commits (`R1` becomes `v6`). The second operation has `baseVersion: 5 < 6` and is rejected as stale. | **First writer wins;** second client fetches the `v6` snapshot and converges. |
| **Edit vs. Delete on the same shape** (Alice deletes `R1` at `v6`; Bob drags `R1` from `v5`) | `R1` no longer exists when Bob's edit runs. Server rejects with `"Element does not exist"`. | **Delete wins;** Bob resyncs and sees `R1` removed. |
| **Duplicate operation retry** (same `operationId` sent twice) | Checked in `room.processedOperations` before conflict checks. | **Idempotent:** returns the original `operation.ack` without re-applying or incrementing `version`. |
| **Malformed / invalid operation** | Rejected by `validateOperation` before entering `saveQueue`. | Rejected with `error`; document version unchanged. |

## Known Limitations
1. **Whole-shape granularity (no field-level merge):** If Alice changes `R1`'s color while Bob simultaneously drags `R1`'s position from the same `baseVersion`, the second edit still conflicts and is rolled back instead of merging color + position.
2. **Discarded local edit on conflict:** The losing user's concurrent edit on a contested shape is rolled back during snapshot recovery rather than automatically rebased onto the new version.
3. **Rapid consecutive edits from the same client before ACK:** If a user modifies the exact same shape twice over a slow connection before `operation.ack` returns for the first edit, the second edit still carries the older `baseVersion` and can be flagged stale.
4. **REST vs. WebSocket snapshots:** Full-canvas REST `PATCH /documents/:id/canvas` overwrites shapes and increments `document.version`, which resets optimistic assumptions for active WebSocket rooms until they resync on conflict.
```

---

## Step 4 — Test Simultaneous Edits (Automated & Manual)

### 4.1 Automated Node Test (Same Shape, Different Shapes, Delete-vs-Edit, Duplicates)

After you finish Steps 1–3, run this script from the **project root** (you can run it with `node --input-type=module` — no extra files needed):

```bash
node --input-type=module <<'EOF'
import { createServer } from "node:http";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import WebSocket from "ws";
import { MongoMemoryServer } from "mongodb-memory-server";
import app from "./backend/app.js";
import Document from "./backend/models/document.model.js";
import { initializeWebSocket } from "./backend/websocket/websocketServer.js";

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri());
const doc = await Document.create({
  title: "Conflict Policy Test",
  ownerId: "user-123",
  collaborators: ["user-456"],
});
const docId = doc._id.toString();

const server = createServer(app);
const wss = initializeWebSocket(server);
await new Promise((r) => server.listen(18200, r));

function connect(userId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:18200/ws?userId=${userId}`);
    const queue = [];
    const waiters = [];
    ws.on("message", (d) => {
      const msg = JSON.parse(d.toString());
      if (waiters.length) waiters.shift()(msg);
      else queue.push(msg);
    });
    ws.nextMsg = () =>
      new Promise((res, rej) => {
        if (queue.length) return res(queue.shift());
        const t = setTimeout(() => rej(new Error("Timeout")), 2000);
        waiters.push((m) => { clearTimeout(t); res(m); });
      });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

const alice = await connect("user-123");
const bob = await connect("user-456");

alice.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
await alice.nextMsg(); // room.joined (v0)
bob.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
await bob.nextMsg();   // room.joined (v0)
await alice.nextMsg(); // user.joined

// Seed two shapes: R1 (v1) and C1 (v2)
alice.send(JSON.stringify({
  type: "element.created",
  operationId: "seed-r1",
  baseVersion: 0,
  payload: { element: { id: "R1", type: "rectangle", x: 10, y: 10, width: 50, height: 50 } },
}));
assert.equal((await alice.nextMsg()).payload.version, 1);
assert.equal((await bob.nextMsg()).version, 1);

bob.send(JSON.stringify({
  type: "element.created",
  operationId: "seed-c1",
  baseVersion: 1,
  payload: { element: { id: "C1", type: "circle", x: 100, y: 100, radius: 30 } },
}));
assert.equal((await bob.nextMsg()).payload.version, 2);
assert.equal((await alice.nextMsg()).version, 2);

// TEST 1: Simultaneous edits to DIFFERENT shapes (both from baseVersion: 2) -> BOTH succeed!
alice.send(JSON.stringify({
  type: "element.updated",
  operationId: "diff-r1",
  baseVersion: 2,
  payload: { element: { id: "R1", type: "rectangle", x: 55, y: 55, width: 50, height: 50 } },
}));
bob.send(JSON.stringify({
  type: "element.updated",
  operationId: "diff-c1",
  baseVersion: 2,
  payload: { element: { id: "C1", type: "circle", x: 200, y: 200, radius: 30 } },
}));
const [aAckDiff, bAckDiff] = [await alice.nextMsg(), await bob.nextMsg()];
// Drain broadcasts (each receives the other's edit + their own ack)
const aMsgs = [aAckDiff, await alice.nextMsg()];
const bMsgs = [bAckDiff, await bob.nextMsg()];
assert.ok(aMsgs.some((m) => m.type === "operation.ack" && m.payload.operationId === "diff-r1"));
assert.ok(bMsgs.some((m) => m.type === "operation.ack" && m.payload.operationId === "diff-c1"));
console.log("PASS Test 1: Concurrent edits to different shapes both accepted");

// TEST 2: Simultaneous edits to the SAME shape R1 (both from baseVersion: 4) -> First wins, second rejected!
alice.send(JSON.stringify({
  type: "element.updated",
  operationId: "same-alice",
  baseVersion: 4,
  payload: { element: { id: "R1", type: "rectangle", x: 999, y: 999, width: 50, height: 50 } },
}));
bob.send(JSON.stringify({
  type: "element.updated",
  operationId: "same-bob",
  baseVersion: 4,
  payload: { element: { id: "R1", type: "rectangle", x: 111, y: 111, width: 50, height: 50 } },
}));
const aliceReply = await alice.nextMsg();
assert.equal(aliceReply.type, "operation.ack");
assert.equal(aliceReply.payload.version, 5);

const bobBroadcast = await bob.nextMsg(); // Alice's v5
assert.equal(bobBroadcast.version, 5);
const bobReject = await bob.nextMsg();    // Bob's stale update rejected
assert.equal(bobReject.type, "error");
assert.ok(bobReject.payload.message.toLowerCase().includes("conflict"));
console.log("PASS Test 2: Concurrent edits to same shape -> Alice won (v5), Bob stale edit rejected");

// TEST 3: Duplicate operationId -> returns original ack (v5), does NOT hit conflict check!
alice.send(JSON.stringify({
  type: "element.updated",
  operationId: "same-alice",
  baseVersion: 4,
  payload: { element: { id: "R1", type: "rectangle", x: 999, y: 999, width: 50, height: 50 } },
}));
const dupAck = await alice.nextMsg();
assert.equal(dupAck.type, "operation.ack");
assert.equal(dupAck.payload.version, 5);
console.log("PASS Test 3: Duplicate operationId returned original ack v5");

// Verify final MongoDB state has Alice's x=999 on R1 and Bob's x=200 on C1 at version 5
const saved = await Document.findById(docId);
assert.equal(saved.version, 5);
assert.equal(saved.canvas.shapes.find((s) => s.id === "R1").x, 999);
assert.equal(saved.canvas.shapes.find((s) => s.id === "C1").x, 200);
console.log("ALL CONFLICT POLICY TESTS PASSED");

alice.close(1000);
bob.close(1000);
for (const c of wss.clients) c.terminate();
await new Promise((r) => wss.close(r));
await new Promise((r) => server.close(r));
await mongoose.disconnect();
await mongod.stop();
EOF
```

---

### 4.2 Manual Browser Test (Two Users)

1. Start Redis (`docker start backend-redis-1`), backend (`cd backend && npm start`), and frontend (`cd frontend && npm run dev`).
2. Open two tabs on the same document:
   - Tab A: `http://localhost:5173/?userId=user-123&documentId=6b1ad71c6b33c4f81b643943`
   - Tab B: `http://localhost:5173/?userId=user-456&documentId=6b1ad71c6b33c4f81b643943`
3. Draw two shapes (`Rectangle` and `Circle`).
4. **Different shapes:** Have Tab A drag the rectangle while Tab B drags the circle -> both moves stay visible in both tabs.
5. **Delete vs. Edit:** Hold/drag the rectangle in Tab B; before releasing the mouse in Tab B, delete that rectangle in Tab A, then release in Tab B -> Tab B sees a rejection error and immediately snaps back to the authoritative state without the deleted rectangle.
