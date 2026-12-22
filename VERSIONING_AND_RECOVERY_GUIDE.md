# Operation Versioning, Gap Detection & Snapshot Recovery Guide

This guide walks you through **learning and implementing** reliable synchronization on top of the exact stack you already have (MongoDB + Express + WebSockets + Redis Pub/Sub — **no Kafka needed**):

1. Assign IDs and monotonic versions to document operations
2. Reject or safely ignore duplicate operations
3. Detect version gaps (both on remote servers and in browser clients)
4. Recover automatically from a known-good persisted snapshot
5. Emit structured logs for accepted, rejected, and missed operations
6. Simulate dropped events and server restarts to prove recovery works

---

## First: Understand the Delivery Problem with Your Current Stack

Look at what your current architecture guarantees — and what it does **not**:

1. **MongoDB** is durable, ordered, and single-truth.
2. **Redis Pub/Sub** is **fire-and-forget** (at-most-once): if Server B briefly drops Redis for 200 ms, or a WebSocket frame drops right before disconnect, an `element.updated` vanishes without replay.
3. **Current `room.joined` + operations have no sequence number:**
   Look at [`backend/websocket/websocketServer.js`](backend/websocket/websocketServer.js#L361-L365): `acceptedOperation` carries `{ type, operationId, payload }` — **no `version`**.
   - If Alice's browser is at state `#3`, misses operation `#4`, and receives operation `#5`, Alice's browser blindly applies `#5` onto `#3`!
   - If `#4` created `rect-A` and `#5` moved `rect-A`, `#5` silently fails or leaves Alice looking at a broken board — with **no signal** that she is out of sync.

### The Core Solution: Monotonic Version + Snapshot Recovery
Instead of introducing a heavy message log like Kafka, pair **two simple guarantees**:
- **Every accepted state mutation increments the document's `version` (`1, 2, 3, ...`) atomically in MongoDB.**
- **Every receiver tracks `lastAppliedVersion`:**
  - `receivedVersion <= lastAppliedVersion` → **Duplicate / stale** → safely ignore (or `ack` if it's our own retry).
  - `receivedVersion === lastAppliedVersion + 1` → **In order!** → apply and increment `lastAppliedVersion`.
  - `receivedVersion > lastAppliedVersion + 1` → **Gap detected!** → **stop applying deltas** and fetch a fresh snapshot from MongoDB.

---

## Important Schema Distinction Before You Code

Look at [`backend/models/document.model.js`](backend/models/document.model.js#L3-L17):
```js
const canvasSchema = new mongoose.Schema({
    version: { type: Number, default: 1 }, // <-- Schema format version (always 1!)
    shapes: { ... }
});
```
Notice `canvas.version` is checked (`=== 1`) by `canvasValidation.middleware.js` and frontend `isValidDocument()`. **Do not repurpose `canvas.version`!**

Instead, add a **top-level `version` field** on `documentSchema` (starting at `0` for new documents) to represent the document's **mutation revision counter**.

---

## Part 1 — Structured Logger (`backend/utils/syncLogger.js`)

Before editing handlers, create a small helper so every server and client decision is logged consistently as single-line JSON (easy to grep and inspect).

Create `backend/utils/syncLogger.js`:
```js
export function logSyncEvent(outcome, details = {}) {
    console.log(
        JSON.stringify({
            timestamp: new Date().toISOString(),
            outcome, // "accepted" | "rejected" | "duplicate" | "gap_detected" | "snapshot_recovered"
            ...details
        })
    );
}
```

Use it everywhere below:
- `"accepted"` when an operation increments `version` and commits to MongoDB
- `"rejected"` when validation, ownership, missing shape, or version conflict rejects an operation
- `"duplicate"` when a repeated `operationId` or older `version` arrives
- `"gap_detected"` when `receivedVersion > expectedVersion`
- `"snapshot_recovered"` when a client or server reloads authoritative state from MongoDB

---

## Part 2 — Add Document Version to MongoDB & REST (`backend/`)

### 2.1 Update `documentSchema` ([`backend/models/document.model.js`](backend/models/document.model.js))
Add `version` right after `collaborators` (**after line 38**):
```js
        version: {
            type: Number,
            default: 0,
            min: 0
        },
```
*(Existing documents in MongoDB that predate this field will read as `undefined`, so always fallback with `document.version ?? 0`.)*

### 2.2 Increment `version` in REST `saveCanvas` ([`backend/controllers/canvasControllers.js`](backend/controllers/canvasControllers.js))
Inside `Document.findOneAndUpdate` (**lines 13–29**), add `$inc: { version: 1 }` alongside `$set`:
```js
        {
            $set: {
                canvas: req.body
            },
            $inc: {
                version: 1
            }
        },
```
And add `version` to `.select("_id title version canvas updatedAt")` (**line 31**), plus pass `version: document.version` in `publishDocumentUpdate(...)` (**line 39**).

> **Check your understanding:** Why `$inc: { version: 1 }` instead of reading `doc.version` in JS and writing `doc.version + 1`? Because `$inc` is atomic inside MongoDB — two concurrent REST saves can never accidentally assign the same version number.

---

## Part 3 — Versioned Operations, Optimistic Concurrency & Gap Recovery (`websocketServer.js`)

Open [`backend/websocket/websocketServer.js`](backend/websocket/websocketServer.js).

### 3.1 Load & send `version` in `getRoom()` and `room.joined`
1. Inside `getRoom()` (**lines 95–108**), store `version: document.version ?? 0` on `room`.
2. In **both** `room.joined` responses (**lines 456–485**), include `version: room.version` inside `payload`:
   ```js
   payload: {
       documentId: room.documentId,
       version: room.version,
       canvas: {
           version: 1,
           shapes: [...room.shapes.values()]
       },
       onlineUsers: getOnlineUsers(room)
   }
   ```

### 3.2 Upgrade `processOperation()` (**lines 319–391**)
Let's enforce three things inside `room.saveQueue`:

1. **Duplicate `operationId`:**
   Look up `const existingVersion = room.processedOperations.get(message.operationId)` (change `processedOperations` from a `Set` to a `Map<operationId, version>` so retries return the **exact** version that originally accepted it!):
   ```js
   if (room.processedOperations.has(message.operationId)) {
       const recordedVersion = room.processedOperations.get(message.operationId);
       logSyncEvent("duplicate", {
           documentId: room.documentId,
           operationId: message.operationId,
           version: recordedVersion,
           userId: ws.userId
       });
       sendMessage(ws, {
           type: "operation.ack",
           payload: {
               operationId: message.operationId,
               version: recordedVersion
           }
       });
       return;
   }
   ```
   *(Tip: To prevent `processedOperations` from growing infinitely on long-lived boards, you can cap it at e.g. 5,000 entries by deleting the oldest key when `size > 5000`!)*

2. **Optional client `baseVersion` conflict check (if client sends `baseVersion`):**
   If `typeof message.baseVersion === "number"` and `message.baseVersion !== room.version`:
   Wait — think carefully! Should *every* concurrent edit by Bob while Alice moved a different shape be rejected?
   - For **strict linearizability**, rejecting when `message.baseVersion !== room.version` forces the client to resync.
   - For **better UX** (our app), `applyOperation` already checks shape existence (`already exists` / `does not exist`), AND MongoDB optimistic locking (`version: room.version` in the `updateOne` filter below) guards against multi-server split-brain! Pick one policy and document it — using the MongoDB `version: room.version` CAS guard is essential in both cases.

3. **Atomic MongoDB Compare-And-Swap (`version: room.version`):**
   ```js
   const nextVersion = room.version + 1;

   const result = await Document.updateOne(
       {
           _id: room.documentId,
           ownerId: room.ownerId,
           version: room.version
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
       logSyncEvent("rejected", {
           documentId: room.documentId,
           operationId: message.operationId,
           userId: ws.userId,
           reason: "version_conflict_or_missing_document",
           expectedRoomVersion: room.version
       });
       throw new Error("Document version conflict; please resync");
   }

   room.version = nextVersion;
   room.shapes = nextShapes;
   room.processedOperations.set(message.operationId, nextVersion);
   ```

4. **Attach `version: nextVersion` everywhere it goes:**
   - `acceptedOperation`: `{ type: message.type, operationId: message.operationId, version: nextVersion, payload: message.payload }`
   - `publishDocumentUpdate`: include `version: nextVersion`
   - `operation.ack`: `{ type: "operation.ack", payload: { operationId: message.operationId, version: nextVersion } }`
   - Log `logSyncEvent("accepted", { documentId: room.documentId, operationId: message.operationId, version: nextVersion, type: message.type, userId: ws.userId })`.
   - Also wrap `applyOperation` rejections in `try/catch` (or log inside `ws.on("message")` `catch`) with `logSyncEvent("rejected", ...)`.

### 3.3 Detect Server-to-Server Gaps in `handleRemoteDocumentEvent()` (**lines 393–432**)
When `Server B` receives a Redis event for an open `room`:
1. If `room.processedOperations.has(event.operationId)` or `event.version <= room.version`:
   Log `"duplicate"` and return without applying!
2. If `event.version > room.version + 1` (a Redis message was missed between servers!):
   - Log `logSyncEvent("gap_detected", { documentId: room.documentId, expectedVersion: room.version + 1, receivedVersion: event.version, serverInstanceId: SERVER_INSTANCE_ID })`.
   - Fetch the fresh document from MongoDB (`const latest = await Document.findById(room.documentId)`), rebuild `room.shapes` and `room.version = latest.version ?? 0`, log `"snapshot_recovered"`, and broadcast `{ type: "sync.snapshot", payload: { documentId: room.documentId, version: room.version, canvas: { version: 1, shapes: [...room.shapes.values()] } } }` to all clients connected to `Server B`!
3. If `event.version === room.version + 1`:
   Apply `applyOperation`, set `room.version = event.version`, record `room.processedOperations.set(event.operationId, event.version)`, and `broadcastToRoom(...)`.

---

## Part 4 — Client Gap Detection & Snapshot Recovery (`frontend/`)

### 4.1 Update [`frontend/src/types.ts`](frontend/src/types.ts)
1. Add optional `version?: number;` to `ElementOperation` (**line 122**).
2. Add `version?: number;` to `room.joined` payload (**line 147**) and `operation.ack` payload (**line 161**).
3. Add a `"sync.snapshot"` message type to `ServerMessage`:
   ```ts
   | {
       type: "sync.snapshot";
       payload: {
         documentId: string;
         version: number;
         canvas: CanvasDocument;
       };
     }
   ```

### 4.2 Track `docVersionRef` & Recover on Gaps in [`frontend/src/App.tsx`](frontend/src/App.tsx)
1. Add `const docVersionRef = useRef(0);` near `seenOperations` (**around line 66**).
2. Create a `recoverFromSnapshot()` helper (wrapped in `useCallback`) that:
   - Prevents overlapping recovery fetches via a `isRecoveringRef` flag
   - Sets `setConnectionStatus("syncing")` and `setWsMessage("Version gap detected. Recovering snapshot...")`
   - Calls `await fetchDocument(activeDocId)`
   - Hydrates `setShapes(normalizeShapes(doc.canvas?.shapes ?? []))`
   - Sets `docVersionRef.current = doc.version ?? 0`
   - Clears `seenOperations.current.clear()`
   - Logs structured JSON to `console.info` (`outcome: "snapshot_recovered"`)
   - Sets `setConnectionStatus("connected")` and clears `wsMessage`
3. Update `handleServerMessage` (**lines 370–462**):
   - **`room.joined` & `sync.snapshot`:**
     Set `docVersionRef.current = message.payload.version ?? 0;` and hydrate `shapes`.
   - **`operation.ack`:**
     Check `const ackVersion = message.payload.version;`:
     - If `ackVersion === docVersionRef.current + 1` → `docVersionRef.current = ackVersion;`
     - If `ackVersion > docVersionRef.current + 1` → log `"gap_detected"` (missed an earlier collaborator operation before our ack!) and call `void recoverFromSnapshot()`!
   - **`element.created` / `element.updated` / `element.deleted`:**
     Check `const opVersion = message.version;`:
     - Duplicate check: `if (seenOperations.current.has(message.operationId) || (typeof opVersion === "number" && opVersion <= docVersionRef.current))` → log `"duplicate"` and `return`!
     - Gap check:
       ```ts
       if (typeof opVersion === "number" && opVersion > docVersionRef.current + 1) {
           console.warn(JSON.stringify({
               outcome: "gap_detected",
               expectedVersion: docVersionRef.current + 1,
               receivedVersion: opVersion,
               operationId: message.operationId
           }));
           void recoverFromSnapshot();
           return;
       }
       ```
     - In-order apply: update `shapes`, and if `typeof opVersion === "number"`, advance `docVersionRef.current = opVersion`.
   - **`error`:**
     If the server rejected with a version conflict (`message.payload.message.includes("version conflict")`), trigger `void recoverFromSnapshot()` so your local board resets to the authoritative MongoDB state instead of keeping an unpersisted ghost shape!

> **Subtle bug to watch out for:** Suppose you drew a shape locally on `handlePointerUp`, sent `element.created`, and *before* `operation.ack` came back, `handleServerMessage` triggered `recoverFromSnapshot()`. Because `recoverFromSnapshot()` fetches the authoritative MongoDB state, any unaccepted/conflicting local draft gets cleanly replaced by the truth!

---

## Part 5 — Experiments: Simulate Failures & Verify Recovery

Once implemented, prove every requirement works with these 3 experiments:

### Experiment A — Duplicate Operation
Send the same `operationId` twice over WebSocket (using a short Node `ws` script):
1. First send: server logs `outcome: "accepted"`, `version: 1`, returns `operation.ack` (`version: 1`).
2. Second send (identical `operationId`): server logs `outcome: "duplicate"`, MongoDB `version` stays `1` (NOT `2`!), returns `operation.ack` (`version: 1`).

### Experiment B — Simulate a Dropped Event (Version Gap)
Temporarily add a dev fault flag in `websocketServer.js` (e.g. `if (process.env.DROP_BROADCAST_VERSION && Number(process.env.DROP_BROADCAST_VERSION) === nextVersion) { ... skip broadcastToRoom ... }`):
1. Start the backend with `DROP_BROADCAST_VERSION=2 PORT=8001 npm start`.
2. Open **Tab 1 (`user-123`)** and **Tab 2 (`user-456`)** on the same shared document (`version: 0`).
3. In Tab 1, draw **Shape #1** (`version: 1`) → Tab 2 receives `version: 1` (`docVersionRef = 1`).
4. In Tab 1, draw **Shape #2** (`version: 2`) → Server drops broadcast to Tab 2! Tab 2 is still at `version: 1`.
5. In Tab 1, draw **Shape #3** (`version: 3`) → Tab 2 receives `version: 3` while expecting `2`!
6. **Observe:**
   - Tab 2 logs `outcome: "gap_detected"` (`expectedVersion: 2, receivedVersion: 3`).
   - Tab 2 refuses to apply `#3` onto stale `#1`, displays `"Syncing document..."`, fetches `GET /documents/:id` (`version: 3`, containing `#1`, `#2`, and `#3`), logs `outcome: "snapshot_recovered"`, and renders all 3 shapes identically to Tab 1!
   *(Remove or unset `DROP_BROADCAST_VERSION` once verified.)*

### Experiment C — Server Restart During Active Editing
1. Start Server A (`8001`) and Server B (`8002`) with Redis running.
2. Open Alice on `8001` and Bob on `8002`.
3. Stop Server A (`Ctrl+C`), have Bob draw 3 shapes on Server B (`version` advances in MongoDB), then restart Server A (`PORT=8001 npm start`).
4. **Observe:** Alice automatically reconnects with backoff, hits `room.joined` + `fetchDocument`, advances `docVersionRef` to Bob's latest `version`, and renders all 3 shapes without stale state!

---

## Completion Checklist ("Done When")
- [ ] Every persisted operation increments `document.version` atomically in MongoDB
- [ ] Repeated `operationId`s or stale versions are logged (`"duplicate"`) and safely ignored/acked
- [ ] Missing a version (gap) triggers `"gap_detected"` + snapshot fetch (`"snapshot_recovered"`) instead of applying out-of-order state
- [ ] Server logs structured JSON for `"accepted"`, `"rejected"`, `"duplicate"`, `"gap_detected"`, and `"snapshot_recovered"`
- [ ] Simulated dropped broadcast and server restart both recover cleanly to the exact MongoDB state
