# Shared Document & Multi-User Collaboration Guide

Right now, your backend enforces **single-owner access** (`ownerId`), so `user-456` is blocked from opening `user-123`'s document (which protects private boards and is why `tests/document.tests.js` expects `404` for unauthorized users).

To let `user-123` and `user-456` open the **same** whiteboard together and see **`ONLINE (2)`**, you add a `collaborators` array to documents and allow access when a user is **either** the `ownerId` **or** listed in `collaborators`.

---

## Overview of Changes

| File | What to change |
|---|---|
| [`backend/models/document.model.js`](models/document.model.js) | Add `collaborators: [String]` field to `documentSchema` |
| [`backend/controllers/documentControllers.js`](controllers/documentControllers.js) | Allow collaborators in `listDocuments` / `getDocument`; add `addCollaborator` |
| [`backend/routes/documentRoutes.js`](routes/documentRoutes.js) | Expose `POST /:id/collaborators` |
| [`backend/controllers/canvasControllers.js`](controllers/canvasControllers.js) | Allow collaborators in `saveCanvas` |
| [`backend/websocket/websocketServer.js`](websocket/websocketServer.js) | Allow collaborators in `getRoom` |

> Existing tests in [`tests/document.tests.js`](../tests/document.tests.js) keep passing because new documents still start with `collaborators: []` (private to `ownerId`).

---

## Step 1 — Add `collaborators` to `documentSchema`

**Where:** [`backend/models/document.model.js`](models/document.model.js), inside `documentSchema` right after `ownerId` (**after line 33**).

```js
        ownerId: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        collaborators: {
            type: [String],
            default: [],
            index: true
        },
        canvas: {
```

---

## Step 2 — Update Document Queries & Add Share Endpoint

**Where:** [`backend/controllers/documentControllers.js`](controllers/documentControllers.js)

### 2.1 Add an `accessFilter(userId)` helper (after line 12)
```js
function accessFilter(userId) {
    return {
        $or: [
            { ownerId: userId },
            { collaborators: userId }
        ]
    };
}
```

### 2.2 Use `accessFilter` in `listDocuments` and `getDocument` (lines 23–48)
- In `listDocuments`:
  ```js
  const documents = await Document.find(
      accessFilter(req.user.id)
  ).sort({ updatedAt: -1 });
  ```
- In `getDocument`:
  ```js
  const document = await Document.findOne({
      _id: req.params.id,
      ...accessFilter(req.user.id)
  });
  ```

> Keep `renameDocument` (**line 60**) and `deleteDocument` (**line 89**) restricted to `ownerId: req.user.id` so only the document owner can rename or delete a board.

### 2.3 Add `addCollaborator` controller (before `export { ... }` at line 99)
```js
async function addCollaborator(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const userId = req.body?.userId;
    if (typeof userId !== "string" || userId.trim().length === 0) {
        return res.status(400).json({
            error: "Valid userId is required"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id // Only owner can invite collaborators
        },
        {
            $addToSet: {
                collaborators: userId.trim()
            }
        },
        {
            returnDocument: "after"
        }
    );

    if (!document) {
        return notFound(res);
    }

    return res.status(200).json(document);
}
```

And export `addCollaborator` in `export { ... }` (**lines 99–105**).

### 2.4 Wire the route in [`backend/routes/documentRoutes.js`](routes/documentRoutes.js)
Import `addCollaborator` from `../controllers/documentControllers.js` and add (around **line 24**):
```js
router.post("/:id/collaborators", addCollaborator);
```

---

## Step 3 — Allow Collaborators in `saveCanvas` (REST)

**Where:** [`backend/controllers/canvasControllers.js`](controllers/canvasControllers.js), **lines 13–17**.

Replace:
```js
    const document = await Document.findOneAndUpdate(
        {
            _id: id, 
            ownerId: req.user.id
        },
```

With:
```js
    const document = await Document.findOneAndUpdate(
        {
            _id: id,
            $or: [
                { ownerId: req.user.id },
                { collaborators: req.user.id }
            ]
        },
```

---

## Step 4 — Allow Collaborators in WebSocket `getRoom()`

**Where:** [`backend/websocket/websocketServer.js`](websocket/websocketServer.js), **lines 37–91**.

### What to understand here
1. **Cached rooms (`rooms` Map):** If `user-123` opened the document first, `room` is already in `rooms`. When `user-456` joins later, checking `existing.ownerId === userId` alone would block them — we must also check `existing.collaborators.has(userId)`.
2. **Share-while-open edge case:** What if `user-123` already has the room open in memory, and *then* shares it with `user-456` via `POST /documents/:id/collaborators`? If we check MongoDB when a cached room rejects `userId` (`Document.exists(...)`), `existing.collaborators` updates automatically without needing to restart the server or close the room.
3. **Database saves in `processOperation` (lines 303–307):** Notice `Document.updateOne` filters by `{ _id: room.documentId, ownerId: room.ownerId }`. Because `room.ownerId` stays set to the document's owner (`user-123`), edits made by `user-456` already persist cleanly without changing `processOperation`!

### Replace `getRoom(documentId, ownerId)` (lines 37–91) with:
```js
function canAccessRoom(room, userId) {
    return (
        room.ownerId === userId ||
        room.collaborators.has(userId)
    );
}

async function getRoom(documentId, userId) {
    if (rooms.has(documentId)) {
        const existing = rooms.get(documentId);
        if (canAccessRoom(existing, userId)) {
            return existing;
        }

        // Re-check DB in case the document was shared while the room was already cached
        const isCollaborator = await Document.exists({
            _id: documentId,
            collaborators: userId
        });

        if (isCollaborator) {
            existing.collaborators.add(userId);
            return existing;
        }

        return null;
    }

    const loadKey = `${documentId}:${userId}`;

    if (roomLoads.has(loadKey)) {
        return roomLoads.get(loadKey);
    }

    const loading = (async () => {
        const document = await Document.findOne({
            _id: documentId,
            $or: [
                { ownerId: userId },
                { collaborators: userId }
            ]
        });

        if (!document) {
            return null;
        }

        if (rooms.has(documentId)) {
            const existing = rooms.get(documentId);
            if (canAccessRoom(existing, userId)) {
                return existing;
            }
            if ((document.collaborators || []).includes(userId)) {
                existing.collaborators.add(userId);
                return existing;
            }
            return null;
        }

        const room = {
            documentId,
            ownerId: document.ownerId,
            collaborators: new Set(document.collaborators || []),
            clients: new Set(),
            connectionsByUser: new Map(),
            shapes: new Map(
                (document.canvas?.shapes || []).map(
                    shape => [shape.id, shape]
                )
            ),
            processedOperations: new Set(),
            saveQueue: Promise.resolve()
        };

        rooms.set(documentId, room);

        return room;
    })();

    roomLoads.set(loadKey, loading);

    try {
        return await loading;
    }
    finally {
        roomLoads.delete(loadKey);
    }
}
```

---

## Step 5 — Test Multi-User Live Collaboration (`ONLINE (2)`)

1. Restart the backend (`cd backend && npm start`) and run `npm test` from the repo root to verify all 20 existing tests still pass.
2. Share your `user-123` document (`6b1ad71c6b33c4f81b643943` or your current `documentId`) with `user-456`:
   ```bash
   curl -X POST http://localhost:8001/documents/<YOUR_DOCUMENT_ID>/collaborators \
     -H "Content-Type: application/json" \
     -H "x-user-id: user-123" \
     -d '{"userId": "user-456"}'
   ```
3. Open **Tab 1**: `http://localhost:5173/?userId=user-123&documentId=<YOUR_DOCUMENT_ID>`
4. Open **Tab 2**: `http://localhost:5173/?userId=user-456&documentId=<YOUR_DOCUMENT_ID>`
5. Both tabs will load the same shapes, show **`ONLINE (2)`** (`user-123` and `user-456`), and sync drawing/dragging/deleting in real time!
