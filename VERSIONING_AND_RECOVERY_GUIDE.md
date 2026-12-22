# Operation Versioning, Gap Detection & Snapshot Recovery — Step-by-Step Guide

This guide gives you **exact before/after code blocks** and **line numbers** matched to your current files so you can type/apply each change yourself and understand *why* it works — without introducing Kafka.

---

## The Big Idea (Read This First!)

1. **Redis Pub/Sub is fire-and-forget:** If a packet is dropped between servers or over WebSocket, Redis does not replay it.
2. **MongoDB is the source of truth:** Every accepted operation increments a monotonic counter **`version` (`1, 2, 3, ...`)** on the document in MongoDB.
3. **Receivers check the sequence:**
   - `receivedVersion <= lastVersion` → **Duplicate or stale** → safely ignore (or re-ack).
   - `receivedVersion === lastVersion + 1` → **In order!** → apply to canvas and update `lastVersion`.
   - `receivedVersion > lastVersion + 1` → **Gap detected!** (You missed an edit!) → **Stop applying partial edits** and fetch the full snapshot from MongoDB.

*(Note: Keep `canvas.version` equal to `1` — that's the JSON format version. Our new mutation counter lives at the top level: `document.version`.)*

---

## Step 1 — Fix Small Typo in `backend/utils/syncLogger.js`

**File:** [`backend/utils/syncLogger.js`](backend/utils/syncLogger.js) (Lines 1–7)

### Current code
```js
export function logSyncEvent(outcome, details = {}) {
    console.log(JSON.stringify({
        timestampt: new Date().toISOString(),
        outcome,
        ...details
    }));
}
```

### Replace with (`timestampt` → `timestamp`)
```js
export function logSyncEvent(outcome, details = {}) {
    console.log(JSON.stringify({
        timestamp: new Date().toISOString(),
        outcome, // "accepted" | "rejected" | "duplicate" | "gap_detected" | "snapshot_recovered"
        ...details
    }));
}
```

**Why:** Every sync event (`accepted`, `rejected`, `duplicate`, `gap_detected`, `snapshot_recovered`) prints one structured JSON line you can search easily in terminal logs.

---

## Step 2 — Schema & REST (`Already Done — Double-Check Only`)

You already completed these two cleanly:
- [`backend/models/document.model.js`](backend/models/document.model.js#L39-L42): `version: { type: Number, default: 0, min: 0 }` is present.
- [`backend/controllers/canvasControllers.js`](backend/controllers/canvasControllers.js#L25-L45): `$inc: { version: 1 }` and `version: document.version` in `publishDocumentUpdate` are present.

---

## Step 3 — Update `backend/websocket/websocketServer.js`

### 3.1 Import `logSyncEvent` (Lines 1–6)

#### Current code (Lines 1–6)
```js
import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";
import { SERVER_INSTANCE_ID, publishDocumentUpdate } from "../config/redis.js";

import Document from "../models/document.model.js";
```

#### Replace with
```js
import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";
import { SERVER_INSTANCE_ID, publishDocumentUpdate } from "../config/redis.js";
import { logSyncEvent } from "../utils/syncLogger.js";

import Document from "../models/document.model.js";
```

---

### 3.2 Change `processedOperations` from `Set` to `Map` in `getRoom()` (Lines 97–115)

#### Current code (Lines 107–113)
```js
            shapes: new Map(
                (document.canvas?.shapes || []).map(
                    shape => [shape.id, shape]
                )
            ),
            processedOperations: new Set(),
            saveQueue: Promise.resolve()
        };
```

#### Replace line 111 (`new Set()` → `new Map()`)
```js
            shapes: new Map(
                (document.canvas?.shapes || []).map(
                    shape => [shape.id, shape]
                )
            ),
            processedOperations: new Map(), // Stores operationId -> accepted version number
            saveQueue: Promise.resolve()
        };
```

**Why:** If a client retries an `operationId`, storing `operationId -> version` in a `Map` lets the server return the exact `version` that accepted it.

---

### 3.3 Finish `processOperation()` (Lines 322–412)

Right now in your `processOperation`:
- Line 377 uses `.add(...)` instead of `.set(...)` (will throw `TypeError` on a `Map`!).
- Line 341 (`applyOperation`) doesn't log `"rejected"` when a shape rule fails.
- Line 389 (`publishDocumentUpdate`) is missing `version: nextVersion` and `"accepted"` log.

#### Current code (Lines 340–406)
```js
        const nextShapes = applyOperation(room.shapes, message);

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
            throw new Error("Document version conflict. please resync");
        }

        room.version = nextVersion;
        room.shapes = nextShapes;

        room.processedOperations.add(message.operationId, nextVersion);

        const acceptedOperation = {
            type: message.type,
            operationId: message.operationId,
            version: nextVersion,
            payload: message.payload
        };

        broadcastToRoom(room, acceptedOperation, ws);

        try {
            await publishDocumentUpdate(room.documentId, {
                source: "websocket",
                userId: ws.userId,
                type: message.type,
                operationId: message.operationId,
                payload: message.payload
            });
        }
        catch (err) {
            console.log("Failed to publish WebSocket event to Redis:", err.message);
        }

        sendMessage(ws, {
            type: "operation.ack",
            payload: {
                operationId: message.operationId,
                version: nextVersion
            }
        });
```

#### Replace lines 340–406 with
```js
        let nextShapes;
        try {
            nextShapes = applyOperation(room.shapes, message);
        } catch (err) {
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

        const result = await Document.updateOne(
            {
                _id: room.documentId,
                ownerId: room.ownerId,
                version: room.version // Guard: fail if MongoDB was modified by another server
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

        // Keep processedOperations bounded so RAM doesn't grow forever
        if (room.processedOperations.size > 5000) {
            const oldestKey = room.processedOperations.keys().next().value;
            room.processedOperations.delete(oldestKey);
        }

        logSyncEvent("accepted", {
            documentId: room.documentId,
            operationId: message.operationId,
            version: nextVersion,
            type: message.type,
            userId: ws.userId
        });

        const acceptedOperation = {
            type: message.type,
            operationId: message.operationId,
            version: nextVersion,
            payload: message.payload
        };

        // Optional fault-injection hook for Experiment B (testing dropped broadcasts)
        const dropVersion = Number(process.env.DROP_BROADCAST_VERSION);
        if (!dropVersion || dropVersion !== nextVersion) {
            broadcastToRoom(room, acceptedOperation, ws);
        } else {
            logSyncEvent("simulated_drop", {
                documentId: room.documentId,
                version: nextVersion,
                operationId: message.operationId
            });
        }

        try {
            await publishDocumentUpdate(room.documentId, {
                source: "websocket",
                userId: ws.userId,
                type: message.type,
                operationId: message.operationId,
                version: nextVersion,
                payload: message.payload
            });
        }
        catch (err) {
            console.log("Failed to publish WebSocket event to Redis:", err.message);
        }

        sendMessage(ws, {
            type: "operation.ack",
            payload: {
                operationId: message.operationId,
                version: nextVersion
            }
        });
```

---

### 3.4 Update `handleRemoteDocumentEvent()` for Cross-Server Gap Detection (Lines 414–457)

#### Current code (Lines 432–455)
```js
    if (
        event.type === "element.created" ||
        event.type === "element.updated" ||
        event.type === "element.deleted"
    ) {
        room.saveQueue = room.saveQueue
            .catch(() => { })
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
```

#### Replace lines 432–455 with
```js
    if (
        event.type === "element.created" ||
        event.type === "element.updated" ||
        event.type === "element.deleted"
    ) {
        room.saveQueue = room.saveQueue
            .catch(() => { })
            .then(async () => {
                // 1. Ignore duplicate or already-applied versions
                if (
                    room.processedOperations.has(event.operationId) ||
                    (typeof event.version === "number" && event.version <= room.version)
                ) {
                    logSyncEvent("duplicate", {
                        documentId: room.documentId,
                        operationId: event.operationId,
                        version: event.version,
                        source: "redis"
                    });
                    return;
                }

                // 2. Detect version gap between Server A and Server B
                if (
                    typeof event.version === "number" &&
                    event.version > room.version + 1
                ) {
                    logSyncEvent("gap_detected", {
                        documentId: room.documentId,
                        expectedVersion: room.version + 1,
                        receivedVersion: event.version,
                        serverInstanceId: SERVER_INSTANCE_ID
                    });

                    const latest = await Document.findById(room.documentId);
                    if (!latest) return;

                    room.version = latest.version ?? 0;
                    room.shapes = new Map(
                        (latest.canvas?.shapes || []).map(shape => [shape.id, shape])
                    );

                    logSyncEvent("snapshot_recovered", {
                        documentId: room.documentId,
                        recoveredVersion: room.version,
                        shapesCount: room.shapes.size,
                        serverInstanceId: SERVER_INSTANCE_ID
                    });

                    broadcastToRoom(room, {
                        type: "sync.snapshot",
                        payload: {
                            documentId: room.documentId,
                            version: room.version,
                            canvas: {
                                version: 1,
                                shapes: [...room.shapes.values()]
                            }
                        }
                    });
                    return;
                }

                // 3. Version matches room.version + 1: apply cleanly in memory
                room.shapes = applyOperation(room.shapes, event);
                if (typeof event.version === "number") {
                    room.version = event.version;
                }
                room.processedOperations.set(event.operationId, room.version);

                broadcastToRoom(room, {
                    type: event.type,
                    operationId: event.operationId,
                    version: room.version,
                    payload: event.payload
                });
            })
            .catch((err) => {
                console.error("Failed to apply remote operation:", err.message);
            });
    }
```

**Why:** If Server B missed a Redis message during a momentary drop, Server B detects `event.version > room.version + 1`, reloads from MongoDB, and pushes a clean `sync.snapshot` to its connected browsers.

---

### 3.5 Log Validation & Format Rejections in `ws.on("message")` (Lines 655–675)

#### Current code (Lines 655–670)
```js
                throw new Error("Unknown message type");

            } catch (error) {
                console.error("WebSocket message error:", error.message);

                sendMessage(ws, {
                    type: "error",
                    payload: {
                        message: error.message
                    }
                });
            }
```

#### Replace with
```js
                throw new Error("Unknown message type");

            } catch (error) {
                logSyncEvent("rejected", {
                    documentId: ws.room?.documentId ?? null,
                    userId: ws.userId,
                    reason: error.message
                });

                sendMessage(ws, {
                    type: "error",
                    payload: {
                        message: error.message
                    }
                });
            }
```
*(Wait: remember `processOperation` already logs `"rejected"` before throwing on L361 and L341. That's fine for visibility, or you can skip logging twice if you prefer.)*

---

## Step 4 — Update Frontend Protocol Types (`frontend/src/types.ts`)

**File:** [`frontend/src/types.ts`](frontend/src/types.ts) (Lines 122–191)

### Current code (Lines 122–191)
```ts
export type ElementOperation = {
  type: OperationType;
  operationId: string;
  payload:
    | { element: Shape }
    | { elementId: string };
};
...
export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        canvas: CanvasDocument;
        onlineUsers: string[];
      };
    }
  | CursorMessage
  | PresenceMessage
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

### Replace `ElementOperation` and `ServerMessage` with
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
And in `ServerMessage`:
```ts
export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        version?: number;
        canvas: CanvasDocument;
        onlineUsers: string[];
      };
    }
  | {
      type: "sync.snapshot";
      payload: {
        documentId: string;
        version: number;
        canvas: CanvasDocument;
      };
    }
  | CursorMessage
  | PresenceMessage
  | ElementOperation
  | {
      type: "operation.ack";
      payload: {
        operationId: string;
        version?: number;
      };
    }
  | {
      type: "error";
      payload: {
        message: string;
      };
    };
```

---

## Step 5 — Client Version Tracking, Gap Detection & Snapshot Recovery (`frontend/src/App.tsx`)

### 5.1 Add Refs (`docVersionRef`, `documentIdRef`, `isRecoveringRef`) (Lines 63–72)

#### Current code (Lines 62–72)
```tsx
  const socketRef = useRef<WebSocket | null>(null);
  const seenOperations = useRef(new Set<string>());
  const reconnectTimerRef = useRef<number | null>(null);
```

#### Add right below `seenOperations`:
```tsx
  const socketRef = useRef<WebSocket | null>(null);
  const seenOperations = useRef(new Set<string>());
  const docVersionRef = useRef<number>(0);
  const isRecoveringRef = useRef(false);
  const documentIdRef = useRef<string | null>(documentId);
  useEffect(() => {
    documentIdRef.current = documentId;
  }, [documentId]);
  const reconnectTimerRef = useRef<number | null>(null);
```

**Why `documentIdRef`?** So `recoverFromSnapshot()` can read the latest `documentId` without making `handleServerMessage` recreate on every render (which would needlessly restart the WebSocket!).

---

### 5.2 Add `recoverFromSnapshot()` Helper (Right before `handleServerMessage`, around Line 320)

#### Add right above `// 5. Handle incoming WebSocket messages`:
```tsx
  const recoverFromSnapshot = useCallback(async () => {
    const activeDocId = documentIdRef.current;
    if (!activeDocId || isRecoveringRef.current) return;

    isRecoveringRef.current = true;
    setConnectionStatus("syncing");
    setWsMessage("Version gap detected. Recovering latest snapshot...");

    try {
      const latestDoc = await fetchDocument(activeDocId);
      if (documentIdRef.current !== activeDocId) return;

      const recoveredShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
      const recoveredVersion = latestDoc.version ?? 0;

      docVersionRef.current = recoveredVersion;
      seenOperations.current.clear();
      setShapes(recoveredShapes);
      setHistory([recoveredShapes]);
      setHistoryIndex(0);
      setSelectedId(null);
      setConnectionStatus("connected");
      setWsMessage("");

      console.info(
        JSON.stringify({
          outcome: "snapshot_recovered",
          documentId: activeDocId,
          recoveredVersion,
          shapesCount: recoveredShapes.length,
        })
      );
    } catch (error) {
      console.error("Snapshot recovery failed:", error);
      setWsMessage("Failed to recover snapshot. Retrying...");
    } finally {
      isRecoveringRef.current = false;
    }
  }, []);
```

---

### 5.3 Update `handleServerMessage()` in `frontend/src/App.tsx` (Lines 325–437)

Update the `room.joined`, `operation.ack`, `element.*`, and `error` cases inside `handleServerMessage`:

#### Current `room.joined` (Lines 327–338)
```tsx
      case "room.joined": {
        const loadedShapes = normalizeShapes(message.payload.canvas.shapes ?? []);
        setShapes(loadedShapes);
        setOnlineUsers(message.payload.onlineUsers ?? []);
        setRemoteCursors({});
        setRoomJoined(true);
        setHistory([loadedShapes]);
        setHistoryIndex(0);
        setSelectedId(null);
        seenOperations.current.clear();
        setWsMessage("");
        return;
      }
```

#### Replace `room.joined` + add `sync.snapshot`:
```tsx
      case "room.joined": {
        const loadedShapes = normalizeShapes(message.payload.canvas.shapes ?? []);
        docVersionRef.current = message.payload.version ?? 0;
        setShapes(loadedShapes);
        setOnlineUsers(message.payload.onlineUsers ?? []);
        setRemoteCursors({});
        setRoomJoined(true);
        setHistory([loadedShapes]);
        setHistoryIndex(0);
        setSelectedId(null);
        seenOperations.current.clear();
        setWsMessage("");
        return;
      }

      case "sync.snapshot": {
        const recoveredShapes = normalizeShapes(message.payload.canvas.shapes ?? []);
        docVersionRef.current = message.payload.version ?? 0;
        setShapes(recoveredShapes);
        setHistory([recoveredShapes]);
        setHistoryIndex(0);
        setSelectedId(null);
        seenOperations.current.clear();
        setConnectionStatus("connected");
        setWsMessage("");
        return;
      }
```

#### Current `operation.ack` through `error` (Lines 374–436)
```tsx
      case "operation.ack": {
        return;
      }

      case "element.created":
      case "element.updated":
      case "element.deleted": {
        if (seenOperations.current.has(message.operationId)) {
          return;
        }

        seenOperations.current.add(message.operationId);
...
      case "error": {
        console.error("Server rejected operation:", message.payload.message);
        setWsMessage(message.payload.message);
        return;
      }
```

#### Replace `operation.ack` and the top of `element.*` + `error`:
```tsx
      case "operation.ack": {
        const ackVersion = message.payload.version;
        if (typeof ackVersion === "number") {
          if (ackVersion > docVersionRef.current + 1) {
            console.warn(
              JSON.stringify({
                outcome: "gap_detected",
                source: "operation.ack",
                expectedVersion: docVersionRef.current + 1,
                receivedVersion: ackVersion,
                operationId: message.payload.operationId,
              })
            );
            void recoverFromSnapshot();
            return;
          }
          if (ackVersion > docVersionRef.current) {
            docVersionRef.current = ackVersion;
          }
        }
        return;
      }

      case "element.created":
      case "element.updated":
      case "element.deleted": {
        const opVersion = message.version;

        // 1. Duplicate / already-applied check
        if (
          seenOperations.current.has(message.operationId) ||
          (typeof opVersion === "number" && opVersion <= docVersionRef.current)
        ) {
          console.info(
            JSON.stringify({
              outcome: "duplicate",
              operationId: message.operationId,
              version: opVersion,
              currentVersion: docVersionRef.current,
            })
          );
          return;
        }

        // 2. Version gap check — DO NOT apply out-of-order updates!
        if (typeof opVersion === "number" && opVersion > docVersionRef.current + 1) {
          console.warn(
            JSON.stringify({
              outcome: "gap_detected",
              expectedVersion: docVersionRef.current + 1,
              receivedVersion: opVersion,
              operationId: message.operationId,
            })
          );
          void recoverFromSnapshot();
          return;
        }

        seenOperations.current.add(message.operationId);
        if (typeof opVersion === "number") {
          docVersionRef.current = opVersion;
        }
        // ...keep your existing element.created / element.updated / element.deleted state updates here!
```
And update `case "error":` right below it:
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
And update `handleServerMessage`'s dependency array at the bottom of `handleServerMessage` (**line 437**):
```tsx
  }, [recoverFromSnapshot]);
```

---

### 5.4 Keep `docVersionRef` Synced on Initial HTTP Fetch (Lines 510–517)

#### Current code (Lines 510–517 in `syncAndConnect`)
```tsx
        setDocumentTitle(latestDoc.title || "Untitled Whiteboard");
        const persistedShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
        setShapes(persistedShapes);
        setHistory([persistedShapes]);
        setHistoryIndex(0);
```

#### Add `docVersionRef.current = latestDoc.version ?? 0;`
```tsx
        setDocumentTitle(latestDoc.title || "Untitled Whiteboard");
        docVersionRef.current = latestDoc.version ?? 0;
        const persistedShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
        setShapes(persistedShapes);
        setHistory([persistedShapes]);
        setHistoryIndex(0);
```

---

## Step 6 — How to Test & Prove Everything Works

### Test 1 — Verify No Syntax/Build Errors
```bash
node --check backend/websocket/websocketServer.js
cd frontend && npm run lint && npm run build
```

### Test 2 — Simulate a Dropped Event (`DROP_BROADCAST_VERSION`)
1. Start the backend with the fault-injection env var set to drop broadcast version `2`:
   ```bash
   cd backend
   DROP_BROADCAST_VERSION=2 PORT=8001 npm start
   ```
2. Open **Tab 1 (`user-123`)** and **Tab 2 (`user-456`)** on the same shared document (check `version` starts at `0`, or set `DROP_BROADCAST_VERSION` to `currentVersion + 2`).
3. In Tab 1, draw **Shape 1** → Tab 2 receives `version = current + 1` and renders Shape 1.
4. In Tab 1, draw **Shape 2** → Server logs `outcome: "simulated_drop"`; Tab 2 does **not** see Shape 2!
5. In Tab 1, draw **Shape 3** → Server sends `version = current + 3` to Tab 2.
6. **Watch Tab 2's DevTools Console + Canvas:**
   - Console logs `outcome: "gap_detected"` (`expectedVersion` vs `receivedVersion`).
   - Tab 2 calls `recoverFromSnapshot()`, logs `outcome: "snapshot_recovered"`, and suddenly **all 3 shapes** (including the dropped Shape 2!) appear cleanly on Tab 2!
7. Restart backend normally without `DROP_BROADCAST_VERSION`:
   ```bash
   PORT=8001 npm start
   ```

### Test 3 — Simulate Duplicate Operations
Run a quick one-liner in `backend/` with `node -e` (replace `<DOC_ID>` with your document ID) to send the same `operationId` twice:
- First message logs `outcome: "accepted"`, returns `operation.ack` with `version: N`.
- Second message (same `operationId`) logs `outcome: "duplicate"`, returns `operation.ack` with `version: N` (and does **not** increment `version` to `N + 1`).

### Test 4 — Simulate Server Restart
1. Start Server A (`PORT=8001 npm start`) and Server B (`PORT=8002 npm start`).
2. Open Alice on `:8001` and Bob on `:8002`.
3. Stop Server A (`Ctrl+C`), draw 2 shapes as Bob on Server B, then restart Server A (`PORT=8001 npm start`).
4. Watch Alice automatically reconnect, recover the latest snapshot (`version` matches MongoDB), and display Bob's 2 shapes.
