# Containerization, Free Cloud Deployment & Multi-Server Failure Guide

This guide walks you step-by-step through:
1. Preparing the codebase for Docker & cloud URLs (`CORS_ORIGIN`, `apiUrl`)
2. Containerizing the API/WebSocket servers, Frontend, MongoDB, and Redis with **Docker Compose** (running **two WebSocket instances** locally)
3. Deploying a **100% free ($0/month)** live instance using **MongoDB Atlas + Upstash Redis + Render + Vercel**
4. Running concurrent-user tests, restarting one server mid-session to verify **reconnection, presence cleanup, and document recovery**
5. Documenting bottlenecks and next improvements

---

## Part 1 — Small Code Updates for Containers & Cloud URLs

### 1.1 Allow Configurable CORS Origins in `backend/app.js`

Currently, `backend/app.js` only allows `http://localhost:5173`. When you deploy the frontend to Vercel (`https://your-app.vercel.app`), the browser will block requests unless that origin is allowed.

**File:** [`backend/app.js`](backend/app.js) (Lines 11–16)

#### Before
```js
const app = express();

app.use(cors({
    origin: "http://localhost:5173"
}));
app.use(express.json({ limit: "1mb" }));
```

#### After
```js
const app = express();

const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin: allowedOrigins
}));
app.use(express.json({ limit: "1mb" }));
```

**Why:** Splitting on commas lets you allow multiple origins (for example `http://localhost:5173,https://your-app.vercel.app`) via one `CORS_ORIGIN` environment variable.

---

### 1.2 Support `?apiUrl=` Override in `frontend/src/api/auth.ts`

Your `websocket.ts` already reads `?wsUrl=`, so adding `?apiUrl=` to `auth.ts` lets you point two browser tabs at two different deployed backend URLs if needed.

**File:** [`frontend/src/api/auth.ts`](frontend/src/api/auth.ts) (Lines 14–21)

#### Before
```ts
export function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return import.meta.env.VITE_API_URL || "http://localhost:8001";
}
```

#### After
```ts
export function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const apiUrl = params.get("apiUrl");
    if (apiUrl) {
        return apiUrl;
    }
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return import.meta.env.VITE_API_URL || "http://localhost:8001";
}
```

---

### 1.3 Add `frontend/vercel.json` (SPA Refresh Routing)

Create [`frontend/vercel.json`](frontend/vercel.json) so refreshing URLs with query parameters or paths on Vercel always serves `index.html`:

```json
{
  "rewrites": [
    { "source": "/(.*)", "destination": "/index.html" }
  ]
}
```

---

## Part 2 — Containerize Everything with Docker & Docker Compose

### 2.1 Create `backend/.dockerignore`

Create [`backend/.dockerignore`](backend/.dockerignore):

```text
node_modules
.env
npm-debug.log
```

---

### 2.2 Create `backend/Dockerfile`

Create [`backend/Dockerfile`](backend/Dockerfile):

```dockerfile
FROM node:22-alpine

WORKDIR /app

# Copy package manifests first so Docker caches `npm install`
COPY package.json ./

RUN npm install --omit=dev

# Copy backend source code
COPY . .

ENV NODE_ENV=production
EXPOSE 8001

CMD ["node", "server.js"]
```

**Why `npm install --omit=dev` instead of copying `node_modules`?** Your host Mac's `node_modules` may contain macOS binaries or workspace symlinks; installing inside `node:22-alpine` builds clean Linux dependencies inside the container.

---

### 2.3 Create `frontend/.dockerignore` and `frontend/Dockerfile`

Create [`frontend/.dockerignore`](frontend/.dockerignore):

```text
node_modules
dist
.env
```

Create [`frontend/Dockerfile`](frontend/Dockerfile) (multi-stage build: Vite compiles React into static files, then Nginx serves them):

```dockerfile
# Stage 1: Build the React + Vite app
FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci

COPY . .

ARG VITE_API_URL=http://localhost:8001
ARG VITE_WS_URL=ws://localhost:8001/ws
ARG VITE_APP_MODE=DEV
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_WS_URL=$VITE_WS_URL
ENV VITE_APP_MODE=$VITE_APP_MODE

RUN npm run build

# Stage 2: Serve static bundle with Nginx
FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
```

**Why two stages?** Vite only runs at build time (`ARG` variables get baked into JS). Shipping Nginx with only `dist/` makes the final image tiny (~45 MB) without shipping Node or source code.

---

### 2.4 Create Root `docker-compose.yml` (MongoDB + Redis + 2 WS Servers + Frontend)

Create [`docker-compose.yml`](docker-compose.yml) in the **project root**:

```yaml
services:
  mongo:
    image: mongo:7
    ports:
      - "27017:27017"
    volumes:
      - mongo_data:/data/db
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
      interval: 5s
      timeout: 5s
      retries: 10

  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10

  ws-server-1:
    build:
      context: ./backend
    ports:
      - "8001:8001"
    environment:
      PORT: 8001
      MONGODB_URI: mongodb://mongo:27017/collaborative_workspace
      REDIS_URL: redis://redis:6379
      AUTH_SECRET: local-compose-dev-secret-change-me
      CORS_ORIGIN: http://localhost:5173
      MODE: DEV
    depends_on:
      mongo:
        condition: service_healthy
      redis:
        condition: service_healthy

  ws-server-2:
    build:
      context: ./backend
    ports:
      - "8002:8002"
    environment:
      PORT: 8002
      MONGODB_URI: mongodb://mongo:27017/collaborative_workspace
      REDIS_URL: redis://redis:6379
      AUTH_SECRET: local-compose-dev-secret-change-me
      CORS_ORIGIN: http://localhost:5173
      MODE: DEV
    depends_on:
      mongo:
        condition: service_healthy
      redis:
        condition: service_healthy

  frontend:
    build:
      context: ./frontend
      args:
        VITE_API_URL: http://localhost:8001
        VITE_WS_URL: ws://localhost:8001/ws
        VITE_APP_MODE: DEV
    ports:
      - "5173:80"
    depends_on:
      - ws-server-1
      - ws-server-2

volumes:
  mongo_data:
```

> **Note:** Notice how inside Docker Compose, services talk to each other by **service name** (`mongodb://mongo:27017/...` and `redis://redis:6379`), NOT `localhost`.

### 2.5 Run the Whole Stack Locally

First stop any local `npm start`, `npm run dev`, or old `backend-redis-1` container using ports `5173`, `6379`, `8001`, or `8002`:

```bash
docker stop backend-redis-1 2>/dev/null || true
docker compose up --build
```

Verify all 5 containers are running in another terminal:
```bash
docker compose ps
curl http://localhost:8001/health
curl http://localhost:8002/health
```

---

## Part 3 — Deploy a Working Instance (100% Free Tier)

You can deploy the entire stack for **$0/month** across four free-tier services:
- **Database:** MongoDB Atlas (`M0` Free Tier — 512 MB)
- **Pub/Sub:** Upstash Redis (Free Tier — 256 MB, TLS `rediss://`, no credit card)
- **Backend (API + WebSocket):** Render (Free Web Service — supports Node.js + WebSockets `wss://`)
- **Frontend:** Vercel (Hobby Free Tier — static React/Vite hosting)

*(Before starting, make sure your latest code, including Part 1 changes, is pushed to GitHub.)*

### Step A — MongoDB Atlas (Free `M0`)
1. Log in to [MongoDB Atlas](https://cloud.mongodb.com) and go to your `M0` cluster (or create a free `M0` cluster).
2. Under **Security → Database Access**, confirm you have a username + password (e.g. `collabUser`).
3. Under **Security → Network Access → Add IP Address**, choose **Allow Access from Anywhere (`0.0.0.0/0`)** (Render's free tier uses dynamic outbound IPs).
4. Click **Connect → Drivers** and copy your connection string:
   ```text
   mongodb+srv://<USER>:<PASSWORD>@<CLUSTER>.mongodb.net/collaborative_workspace?retryWrites=true&w=majority
   ```

### Step B — Upstash Redis (Free Tier)
1. Sign up free at [Upstash](https://console.upstash.com).
2. Click **Create Database**:
   - Name: `collab-redis`
   - Region: choose the region closest to your Render region (e.g. `us-east-1` / Oregon / Singapore).
   - Plan: **Free**.
3. Open the database details page, click **Connect** (or copy the Redis URL starting with `rediss://`):
   ```text
   rediss://default:<UPSTASH_PASSWORD>@<YOUR_ENDPOINT>.upstash.io:6379
   ```
   *(Because `backend/config/redis.js` uses `redis` v6 `createClient({ url })`, a `rediss://` URL automatically uses TLS.)*

### Step C — Backend on Render (Free Web Service)
1. Sign up free at [Render](https://dashboard.render.com) with GitHub.
2. Click **New + → Web Service** and select your `collaborative-workspace` repository.
3. Configure:
   - **Name:** `collab-workspace-backend`
   - **Root Directory:** `backend`
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** **Free**
4. Under **Environment Variables**, add:
   - `MONGODB_URI` = your Atlas `mongodb+srv://...` string
   - `REDIS_URL` = your Upstash `rediss://...` string
   - `AUTH_SECRET` = a long random string (you can generate one with `openssl rand -hex 32`)
   - `CORS_ORIGIN` = `http://localhost:5173` *(you will update this with your Vercel URL right after Step D)*
   - `MODE` = `PROD` (or `DEV`)
   *(Do **not** hardcode `PORT` on Render — Render injects `PORT` automatically, and `server.js` already reads `process.env.PORT`.)*
5. Click **Deploy Web Service**. Once live, copy your backend URL, e.g.:
   `https://collab-workspace-backend.onrender.com`
   Test `https://collab-workspace-backend.onrender.com/health` in your browser -> should return `{"message":"OK"}`.

### Step D — Frontend on Vercel (Free Hobby Tier)
1. Sign up free at [Vercel](https://vercel.com) with GitHub.
2. Click **Add New → Project** and import `collaborative-workspace`.
3. Configure:
   - **Framework Preset:** `Vite`
   - **Root Directory:** `frontend`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Open **Environment Variables** and add:
   - `VITE_API_URL` = `https://collab-workspace-backend.onrender.com` *(no trailing slash)*
   - `VITE_WS_URL` = `wss://collab-workspace-backend.onrender.com/ws` *(notice `wss://` because Vercel is `https://`)*
   - `VITE_APP_MODE` = `PROD` *(or `DEV`)*
5. Click **Deploy**. Copy your live Vercel URL, e.g. `https://collaborative-workspace-xyz.vercel.app`.

### Step E — Wire Vercel URL Back into Render CORS
1. Go back to Render → your service → **Environment**.
2. Update `CORS_ORIGIN` to:
   `https://collaborative-workspace-xyz.vercel.app,http://localhost:5173`
3. Save (Render auto-redeploys).
4. Open your Vercel URL, sign up two users in two tabs (or normal + incognito), invite the second user (`POST /documents/:id/collaborators` or via curl), and verify live drawing works across the internet!

*(Optional Bonus: To test **two** cloud WS servers for free, create a second Render Free Web Service `collab-workspace-backend-2` with the exact same `MONGODB_URI`, `REDIS_URL`, `AUTH_SECRET`, and `CORS_ORIGIN`, then open Tab 2 with `?apiUrl=https://collab-workspace-backend-2.onrender.com&wsUrl=wss://collab-workspace-backend-2.onrender.com/ws`!)*

---

## Part 4 — Test Concurrent Users & Server Failure Recovery

Run these tests against your **Docker Compose** setup (`ws-server-1` on `8001` and `ws-server-2` on `8002`):

### 4.1 Concurrent Multi-User Load Script

Save or run this script with `docker compose up` active to test 5 concurrent users across both WebSocket servers (`8001` & `8002`) and record metrics:

```bash
node --input-type=module <<'EOF'
import assert from "node:assert/strict";
import WebSocket from "ws";

const URL_1 = "http://127.0.0.1:8001";
const URL_2 = "http://127.0.0.1:8002";
const WS_1 = "ws://127.0.0.1:8001/ws";
const WS_2 = "ws://127.0.0.1:8002/ws";

async function signupOrLogin(baseUrl, username) {
  let res = await fetch(`${baseUrl}/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "password123" }),
  });
  if (res.status === 409) {
    res = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "password123" }),
    });
  }
  return res.json();
}

function connect(wsEndpoint, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsEndpoint}?token=${encodeURIComponent(token)}`);
    const received = [];
    ws.on("message", (d) => received.push(JSON.parse(d.toString())));
    ws.received = received;
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

const users = await Promise.all(
  ["load1", "load2", "load3", "load4", "load5"].map((u) => signupOrLogin(URL_1, u))
);

const docRes = await fetch(`${URL_1}/documents`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${users[0].token}` },
  body: JSON.stringify({ title: "Docker Multi-Server Test" }),
});
const doc = await docRes.json();

for (const u of users.slice(1)) {
  await fetch(`${URL_1}/documents/${doc._id}/collaborators`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${users[0].token}` },
    body: JSON.stringify({ username: u.user.username }),
  });
}

// Connect users 0,1,2 to ws-server-1 (8001) and users 3,4 to ws-server-2 (8002)
const sockets = await Promise.all([
  connect(WS_1, users[0].token),
  connect(WS_1, users[1].token),
  connect(WS_1, users[2].token),
  connect(WS_2, users[3].token),
  connect(WS_2, users[4].token),
]);

for (const ws of sockets) {
  ws.send(JSON.stringify({ type: "room.join", payload: { documentId: doc._id } }));
}
await new Promise((r) => setTimeout(r, 300));

// Each of the 5 users draws 5 shapes on their own unique IDs simultaneously
const start = performance.now();
for (let round = 0; round < 5; round++) {
  await Promise.all(
    sockets.map((ws, idx) =>
      ws.send(
        JSON.stringify({
          type: "element.created",
          operationId: `load-${idx}-${round}-${Date.now()}`,
          baseVersion: 0,
          payload: {
            element: {
              id: `shape-${idx}-${round}`,
              type: "rectangle",
              x: idx * 60,
              y: round * 40,
              width: 30,
              height: 30,
            },
          },
        })
      )
    )
  );
  await new Promise((r) => setTimeout(r, 80));
}
await new Promise((r) => setTimeout(r, 400));
const elapsedMs = Math.round(performance.now() - start);

const finalDoc = await fetch(`${URL_2}/documents/${doc._id}`, {
  headers: { Authorization: `Bearer ${users[0].token}` },
}).then((r) => r.json());

console.log(`Elapsed: ${elapsedMs}ms, Shapes saved: ${finalDoc.canvas.shapes.length}, Doc version: ${finalDoc.version}`);
console.log("Server 1 metrics:", await fetch(`${URL_1}/metrics`).then((r) => r.json()));
console.log("Server 2 metrics:", await fetch(`${URL_2}/metrics`).then((r) => r.json()));

assert.equal(finalDoc.canvas.shapes.length, 25);
for (const ws of sockets) ws.close(1000);
EOF
```

Record the output (`Elapsed ms`, `Shapes saved`, `Server 1 metrics`, `Server 2 metrics`) in your repository's documentation!

---

### 4.2 Server Failure & Restart Walkthrough (Docker Compose)

Demonstrate live failover while users are connected:

1. Open two browser tabs with `docker compose up` running:
   - **Tab A (Alice on Server 1):** `http://localhost:5173/?wsPort=8001` -> sign up/log in as `alice`.
   - Copy the `documentId` from Tab A's URL, and invite `bob`:
     ```bash
     # Replace <ALICE_TOKEN> and <DOC_ID> from DevTools Application -> sessionStorage
     curl -X POST http://localhost:8001/documents/<DOC_ID>/collaborators \
       -H "Content-Type: application/json" \
       -H "Authorization: Bearer <ALICE_TOKEN>" \
       -d '{"username":"bob"}'
     ```
   - **Tab B (Bob on Server 2):** `http://localhost:5173/?wsPort=8002&documentId=<DOC_ID>` -> sign up/log in as `bob`.
2. Draw a shape in Tab A -> confirm it appears in Tab B.
3. **Kill/restart Server 1 while Alice is connected:**
   ```bash
   docker compose restart ws-server-1
   ```
4. **Observe what happens in Tab A (Alice):**
   - `server.js` `shutdown()` closes Alice's WebSocket with code `1001`.
   - Tab A's UI switches to `reconnecting`, disables drawing, clears stale `onlineUsers` and `remoteCursors` (presence cleanup!), and runs exponential backoff retries.
5. **While Server 1 is restarting, draw a circle in Tab B (Bob on Server 2):**
   - Bob is unaffected because Server 2 (`:8002`) is still healthy and writes directly to MongoDB.
6. **Observe recovery in Tab A (Alice):**
   - Once `ws-server-1` boots back up, Tab A automatically reconnects, calls `fetchDocument()` (`GET /documents/:id`), rejoins the room, and renders Bob's circle (`document recovery` + `reconnection` verified!).

---

## Part 5 — Document Bottlenecks & Next Improvements (`ARCHITECTURE_AND_SCALING.md`)

Create [`ARCHITECTURE_AND_SCALING.md`](ARCHITECTURE_AND_SCALING.md) in the project root to satisfy Requirement 8 (plus paste your recorded test results from Part 4.1):

```markdown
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
```
