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