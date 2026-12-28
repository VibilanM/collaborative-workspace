# Deployment, Bottlenecks & Scaling Notes

## Recorded Multi-Client Test Results
- Environment: Docker Compose (`mongo:7`, `redis:7-alpine`, `ws-server-1`, `ws-server-2`, `frontend`)
- Concurrent users tested: 5 clients across 2 WS servers (25 concurrent shape operations)
- Result: _(paste your observed elapsed ms, version count, and `/metrics` snapshot here)_

## Current Bottlenecks & Limitations

1. **Whole-canvas replacement in MongoDB on every operation**
   - Every `element.created` / `updated` / `deleted` rewrites the entire `canvas.shapes` array (`$set: { "canvas.shapes": [...] }`).
   - At 5,000 shapes, each small drag re-serializes and writes megabytes of BSON.
   - **Next improvement:** Store elements in a separate `elements` collection (or append an operation log + periodic snapshots) so updates only touch one element document.

2. **Instance-local presence (`onlineUsers` & `connectionsByUser`)**
   - `room.connectionsByUser` lives inside each Node server's RAM and `user.joined`/`user.left` are broadcast locally.
   - Alice (on Server 1) and Bob (on Server 2) do not see each other in `Online Users` until both connect to the same instance or presence is moved to Redis.
   - **Next improvement:** Track presence in Redis (`HSET`/`SADD` with TTL refreshed by WebSocket ping/pong) and publish `user.joined`/`user.left` events over Redis Pub/Sub.

3. **Fire-and-forget Redis Pub/Sub & single Redis SPOF**
   - If a Redis Pub/Sub message drops during a momentary disconnect, Redis does not buffer or replay it (relying on client gap detection + HTTP snapshot recovery).
   - **Next improvement:** Use Redis Streams (`XADD` / consumer groups) or a managed clustered Pub/Sub tier with automatic reconnect/replay.

4. **Cross-server write contention on the same document**
   - Each server has its own `room.saveQueue`; two servers editing the same document at the exact same millisecond compete on MongoDB's `version` filter, forcing the slower server to fail with `Document version conflict` and resync.
   - **Next improvement:** Route all sockets for a given `documentId` to the same WebSocket node via consistent-hashing / sticky load balancing (Nginx or cloud LB), or move room coordination to a dedicated stateful actor/worker per document.

5. **Free-tier operational limits (Render / Atlas / Upstash)**
   - Render Free Web Services sleep after 15 minutes of inactivity (~30–50s cold start), and WebSocket connections drop on sleep or redeploy.
   - Atlas `M0` limits concurrent connections (500) and storage (512 MB); Upstash Free caps monthly commands/bandwidth.