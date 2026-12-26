# Authentication, Security, Observability & End-to-End Tests — Step-by-Step Guide

This guide walks you through replacing your temporary `mockAuth` (`user-123` / `user-456` headers) with **real user signup/login**, **authenticated WebSocket connections**, **strict payload & message validation**, **live metrics (`GET /metrics`)**, and **repeatable automated tests**.

Everything uses **Node.js built-ins (`node:crypto`, `node:test`)** and your existing packages — no extra `npm install` needed.

---

## Big Picture: How Every Layer Fits Together

1. **Signup / Login (`POST /auth/signup`, `POST /auth/login`):**
   - Passwords are salted and hashed with `crypto.scryptSync` (never stored in plain text).
   - The backend issues a signed **HS256 JWT token** (`AUTH_SECRET` in `.env`) containing `{ sub: user._id, username, exp }`.
2. **REST & WebSocket Authentication:**
   - REST requests must send `Authorization: Bearer <token>`. Missing/invalid tokens return **`401 Unauthorized`** (no default fallback user!).
   - WebSocket connections connect with `?token=<token>`. Missing/invalid tokens are closed immediately with **`1008 Unauthorized`**.
3. **Document Membership & Payload Limits:**
   - `room.join` checks MongoDB (`ownerId === userId || collaborators.includes(userId)`). Non-members cannot join or edit.
   - `WebSocketServer` enforces `maxPayload: 256 * 1024` (256 KB), Express enforces `1mb`, and `validateOperation` bounds `id`, `text`, and `freedraw.points`.
4. **Basic Observability (`GET /metrics`):**
   - Tracks `activeConnections`, `totalConnections`, `authFailures`, `eventsAccepted`, `eventsDuplicate`, `eventsRejected`, `cursorMoves`, `errorsTotal`, `eventsPerMinute`, and `errorsByReason`.

---

## Part 1 — Metrics & Observability

### 1.1 Create `backend/utils/metrics.js`

Create a new file [`backend/utils/metrics.js`](backend/utils/metrics.js):

```js
const WINDOW_MS = 60_000;
const startedAt = Date.now();

const state = {
    activeConnections: 0,
    totalConnections: 0,
    authFailures: 0,
    unauthorizedRoomJoins: 0,
    eventsAccepted: 0,
    eventsDuplicate: 0,
    eventsRejected: 0,
    cursorMoves: 0,
    errorsTotal: 0,
    errorsByReason: new Map(),
    eventTimestamps: []
};

function pruneOldTimestamps(now) {
    const cutoff = now - WINDOW_MS;
    while (state.eventTimestamps.length > 0 && state.eventTimestamps[0] < cutoff) {
        state.eventTimestamps.shift();
    }
}

function recordEventTimestamp() {
    const now = Date.now();
    state.eventTimestamps.push(now);
    pruneOldTimestamps(now);
}

export const metrics = {
    connectionOpened() {
        state.activeConnections += 1;
        state.totalConnections += 1;
    },

    connectionClosed() {
        state.activeConnections = Math.max(0, state.activeConnections - 1);
    },

    authFailed() {
        state.authFailures += 1;
    },

    unauthorizedRoomJoin() {
        state.unauthorizedRoomJoins += 1;
    },

    recordEvent(outcome) {
        recordEventTimestamp();
        if (outcome === "accepted") state.eventsAccepted += 1;
        else if (outcome === "duplicate") state.eventsDuplicate += 1;
        else if (outcome === "rejected") state.eventsRejected += 1;
        else if (outcome === "cursor") state.cursorMoves += 1;
    },

    recordError(reason = "unknown") {
        state.errorsTotal += 1;
        const key = String(reason).slice(0, 100);
        state.errorsByReason.set(key, (state.errorsByReason.get(key) ?? 0) + 1);
    },

    getSnapshot() {
        pruneOldTimestamps(Date.now());
        const eventsPerMinute = state.eventTimestamps.length;

        return {
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            activeConnections: state.activeConnections,
            totalConnections: state.totalConnections,
            authFailures: state.authFailures,
            unauthorizedRoomJoins: state.unauthorizedRoomJoins,
            eventsAccepted: state.eventsAccepted,
            eventsDuplicate: state.eventsDuplicate,
            eventsRejected: state.eventsRejected,
            cursorMoves: state.cursorMoves,
            errorsTotal: state.errorsTotal,
            eventsPerMinute,
            eventsPerSecond: Number((eventsPerMinute / 60).toFixed(2)),
            errorsByReason: Object.fromEntries(state.errorsByReason)
        };
    },

    reset() {
        state.activeConnections = 0;
        state.totalConnections = 0;
        state.authFailures = 0;
        state.unauthorizedRoomJoins = 0;
        state.eventsAccepted = 0;
        state.eventsDuplicate = 0;
        state.eventsRejected = 0;
        state.cursorMoves = 0;
        state.errorsTotal = 0;
        state.errorsByReason.clear();
        state.eventTimestamps.length = 0;
    }
};
```

**Why:** Keeping a rolling 60-second array of event timestamps gives you real `eventsPerMinute` and `eventsPerSecond` without needing Prometheus yet.

---

## Part 2 — User Signup, Login & Real Auth Middleware

### 2.1 Create `backend/models/user.model.js`

Create [`backend/models/user.model.js`](backend/models/user.model.js):

```js
import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
    {
        username: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true,
            minlength: 3,
            maxlength: 30
        },
        passwordHash: {
            type: String,
            required: true
        }
    },
    {
        timestamps: true
    }
);

const User = mongoose.model("User", userSchema);

export default User;
```

---

### 2.2 Create `backend/utils/authToken.js`

Create [`backend/utils/authToken.js`](backend/utils/authToken.js):

```js
import {
    createHmac,
    randomBytes,
    scryptSync,
    timingSafeEqual
} from "node:crypto";

const AUTH_SECRET = process.env.AUTH_SECRET || "dev-secret-change-in-production";
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function hashPassword(password) {
    const salt = randomBytes(16).toString("hex");
    const derived = scryptSync(password, salt, 64).toString("hex");
    return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
    if (typeof storedHash !== "string" || !storedHash.includes(":")) {
        return false;
    }

    const [salt, expectedHex] = storedHash.split(":");
    const actual = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");

    if (actual.length !== expected.length) {
        return false;
    }

    return timingSafeEqual(actual, expected);
}

export function signAuthToken(user) {
    const header = Buffer.from(
        JSON.stringify({ alg: "HS256", typ: "JWT" })
    ).toString("base64url");

    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
        JSON.stringify({
            sub: user._id.toString(),
            username: user.username,
            iat: now,
            exp: now + TOKEN_TTL_SECONDS
        })
    ).toString("base64url");

    const data = `${header}.${payload}`;
    const signature = createHmac("sha256", AUTH_SECRET)
        .update(data)
        .digest("base64url");

    return `${data}.${signature}`;
}

export function verifyAuthToken(token) {
    if (typeof token !== "string") return null;

    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [header, payloadB64, signature] = parts;
    const expectedSig = createHmac("sha256", AUTH_SECRET)
        .update(`${header}.${payloadB64}`)
        .digest("base64url");

    const actualBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expectedSig);

    if (
        actualBuf.length !== expectedBuf.length ||
        !timingSafeEqual(actualBuf, expectedBuf)
    ) {
        return null;
    }

    try {
        const payload = JSON.parse(
            Buffer.from(payloadB64, "base64url").toString("utf8")
        );

        if (
            !payload ||
            typeof payload.sub !== "string" ||
            typeof payload.username !== "string" ||
            typeof payload.exp !== "number"
        ) {
            return null;
        }

        if (payload.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }

        return payload;
    }
    catch {
        return null;
    }
}
```

**Why `timingSafeEqual`?** Comparing signatures and password hashes in constant time prevents timing side-channel attacks. Also consider adding `AUTH_SECRET=your-long-random-secret` to `backend/.env`.

---

### 2.3 Create `backend/controllers/authControllers.js` and `backend/routes/authRoutes.js`

Create [`backend/controllers/authControllers.js`](backend/controllers/authControllers.js):

```js
import User from "../models/user.model.js";
import { hashPassword, signAuthToken, verifyPassword } from "../utils/authToken.js";
import { metrics } from "../utils/metrics.js";

function normalizeUsername(raw) {
    return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

export async function signup(req, res) {
    const username = normalizeUsername(req.body?.username);
    const password = req.body?.password;

    if (username.length < 3 || username.length > 30 || !/^[a-z0-9._-]+$/.test(username)) {
        return res.status(400).json({
            error: "Username must be 3-30 characters (letters, numbers, ., _, -)"
        });
    }

    if (typeof password !== "string" || password.length < 6 || password.length > 128) {
        return res.status(400).json({
            error: "Password must be 6-128 characters"
        });
    }

    const existing = await User.exists({ username });
    if (existing) {
        return res.status(409).json({
            error: "Username already taken"
        });
    }

    const user = await User.create({
        username,
        passwordHash: hashPassword(password)
    });

    const token = signAuthToken(user);

    return res.status(201).json({
        token,
        user: {
            id: user._id.toString(),
            username: user.username
        }
    });
}

export async function login(req, res) {
    const username = normalizeUsername(req.body?.username);
    const password = req.body?.password;

    if (!username || typeof password !== "string") {
        return res.status(400).json({
            error: "Username and password are required"
        });
    }

    const user = await User.findOne({ username });
    if (!user || !verifyPassword(password, user.passwordHash)) {
        metrics.authFailed();
        return res.status(401).json({
            error: "Invalid username or password"
        });
    }

    const token = signAuthToken(user);

    return res.status(200).json({
        token,
        user: {
            id: user._id.toString(),
            username: user.username
        }
    });
}

export function me(req, res) {
    return res.status(200).json({
        user: req.user
    });
}
```

Create [`backend/routes/authRoutes.js`](backend/routes/authRoutes.js):

```js
import { Router } from "express";
import { signup, login, me } from "../controllers/authControllers.js";
import { requireAuth } from "../middleware/auth.middleware.js";

const router = Router();

router.post("/signup", signup);
router.post("/login", login);
router.get("/me", requireAuth, me);

export default router;
```

---

### 2.4 Create `backend/middleware/auth.middleware.js`

Create [`backend/middleware/auth.middleware.js`](backend/middleware/auth.middleware.js):

```js
import { verifyAuthToken } from "../utils/authToken.js";
import { metrics } from "../utils/metrics.js";

export function requireAuth(req, res, next) {
    const header = req.get("authorization") || "";
    const [scheme, token] = header.split(" ");

    if (scheme !== "Bearer" || !token) {
        metrics.authFailed();
        return res.status(401).json({
            error: "Authentication required"
        });
    }

    const payload = verifyAuthToken(token);
    if (!payload) {
        metrics.authFailed();
        return res.status(401).json({
            error: "Invalid or expired token"
        });
    }

    req.user = {
        id: payload.sub,
        username: payload.username
    };

    next();
}
```

**Why remove the old fallback?** Previously, `mockAuth` fell back to `"user-123"` whenever no header was sent, meaning unauthenticated callers could read `user-123`'s boards. `requireAuth` rejects any request without a valid signed Bearer token.

---

### 2.5 Update `backend/app.js` (Lines 1–30)

**File:** [`backend/app.js`](backend/app.js)

#### Before (Lines 1–30)
```js
import express from "express";
import cors from "cors";
import healthRoutes from "./routes/healthRoutes.js";
import documentRoutes from "./routes/documentRoutes.js";
import { mockAuth } from "./middleware/mockAuth.middleware.js";
import errorHandler from "./middleware/error.middleware.js";
import canvasRoutes from "./routes/canvasRoutes.js";

const app = express();

app.use(cors({
    origin: "http://localhost:5173"
}));
app.use(express.json({ limit: "5mb" }));

app.use("/health", healthRoutes);

app.use("/documents", mockAuth, documentRoutes);

app.use("/documents", mockAuth, canvasRoutes);

app.use((req, res) => {
    res.status(404).json({
        error: "Route not found"
    });
});

app.use(errorHandler);

export default app;
```

#### After
```js
import express from "express";
import cors from "cors";
import healthRoutes from "./routes/healthRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import documentRoutes from "./routes/documentRoutes.js";
import { requireAuth } from "./middleware/auth.middleware.js";
import errorHandler from "./middleware/error.middleware.js";
import canvasRoutes from "./routes/canvasRoutes.js";
import { metrics } from "./utils/metrics.js";

const app = express();

app.use(cors({
    origin: "http://localhost:5173"
}));
app.use(express.json({ limit: "1mb" }));

app.use("/health", healthRoutes);
app.get("/metrics", (req, res) => {
    res.status(200).json(metrics.getSnapshot());
});

app.use("/auth", authRoutes);

app.use("/documents", requireAuth, documentRoutes);

app.use("/documents", requireAuth, canvasRoutes);

app.use((req, res) => {
    res.status(404).json({
        error: "Route not found"
    });
});

app.use(errorHandler);

export default app;
```

---

### 2.6 Allow Adding Collaborators by Username or ID in `backend/controllers/documentControllers.js`

**File:** [`backend/controllers/documentControllers.js`](backend/controllers/documentControllers.js)

#### Before (Lines 1–4 and 126–157)
```js
import mongoose from "mongoose";
import Document from "../models/document.model.js";
import { publishDocumentUpdate } from "../config/redis.js";
```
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
            ownerId: req.user.id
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
```

#### After
```js
import mongoose from "mongoose";
import Document from "../models/document.model.js";
import User from "../models/user.model.js";
import { publishDocumentUpdate } from "../config/redis.js";
```
```js
async function addCollaborator(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const rawTarget = req.body?.userId || req.body?.username;
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
        return res.status(400).json({
            error: "Valid userId or username is required"
        });
    }

    const target = rawTarget.trim();
    const targetUser = mongoose.isValidObjectId(target)
        ? await User.findById(target)
        : await User.findOne({ username: target.toLowerCase() });

    if (!targetUser) {
        return res.status(404).json({
            error: "Collaborator user not found"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id
        },
        {
            $addToSet: {
                collaborators: targetUser._id.toString()
            }
        },
        {
            returnDocument: "after"
        }
    );
```

**Why:** Now you can invite a user by their `username` (e.g. `{ "username": "bob" }`) OR their user ID, and you'll never accidentally grant access to a nonexistent user.

---

## Part 3 — Authenticate WebSockets, Enforce Payload Limits & Record Metrics

**File:** [`backend/websocket/websocketServer.js`](backend/websocket/websocketServer.js)

### 3.1 Replace `MOCK_USERS` with `verifyAuthToken` & `metrics` (Lines 1–16)

#### Before (Lines 1–16)
```js
import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";
import { SERVER_INSTANCE_ID, publishDocumentUpdate } from "../config/redis.js";
import { logSyncEvent } from "../utils/syncLogger.js";

import Document from "../models/document.model.js";

const rooms = new Map();
const roomLoads = new Map();

const MOCK_USERS = new Set([
    "user-123",
    "user-456"
]);
```

#### After
```js
import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";
import { SERVER_INSTANCE_ID, publishDocumentUpdate } from "../config/redis.js";
import { logSyncEvent } from "../utils/syncLogger.js";
import { verifyAuthToken } from "../utils/authToken.js";
import { metrics } from "../utils/metrics.js";

import Document from "../models/document.model.js";

const rooms = new Map();
const roomLoads = new Map();
```

---

### 3.2 Enforce Strict Bounds in `isValidShape()` & `validateOperation()` (Lines 183–270)

#### Before (Lines 183–270)
```js
function isValidShape(shape) {
    if (!shape ||
        typeof shape !== "object" ||
        typeof shape.id !== "string" ||
        shape.id.length === 0
    ) {
        return false;
    }
...
    if (shape.type === "freedraw") {
        return (
            Array.isArray(shape.points) &&
            shape.points.every(
                pt => Array.isArray(pt) && pt.length >= 2 && isNumber(pt[0]) && isNumber(pt[1])
            )
        );
    }

    if (shape.type === "text") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            typeof shape.text === "string"
        );
    }

    return false;
}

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
```

#### After
```js
function isValidShape(shape) {
    if (!shape ||
        typeof shape !== "object" ||
        Array.isArray(shape) ||
        typeof shape.id !== "string" ||
        shape.id.length === 0 ||
        shape.id.length > 128
    ) {
        return false;
    }
...
    if (shape.type === "freedraw") {
        return (
            Array.isArray(shape.points) &&
            shape.points.length <= 5000 &&
            shape.points.every(
                pt => Array.isArray(pt) && pt.length >= 2 && pt.length <= 3 && isNumber(pt[0]) && isNumber(pt[1])
            )
        );
    }

    if (shape.type === "text") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            typeof shape.text === "string" &&
            shape.text.length <= 5000
        );
    }

    return false;
}

function validateOperation(message) {
    if (
        !message ||
        typeof message !== "object" ||
        Array.isArray(message) ||
        typeof message.operationId !== "string" ||
        message.operationId.length < 1 ||
        message.operationId.length > 128 ||
        !message.payload ||
        typeof message.payload !== "object" ||
        Array.isArray(message.payload)
    ) {
        return false;
    }
```

Also update `element.deleted` in `validateOperation` (Lines 262–268) to bound `elementId` length:
```js
    if (message.type === "element.deleted") {
        return (
            typeof message.payload.elementId === "string" &&
            message.payload.elementId.length > 0 &&
            message.payload.elementId.length <= 128
        );
    }
```

---

### 3.3 Record Operation Metrics in `processOperation()` (Lines 322–465)

#### Before (Lines 326–331 and 446–456)
```js
        if (room.processedOperations.has(message.operationId)) {
            const recordedVersion = room.processedOperations.get(message.operationId);
            logSyncEvent("duplicate", {
```
```js
        logSyncEvent("accepted", {
            documentId: room.documentId,
            operationId: message.operationId,
            version: nextVersion,
            type: message.type,
            userId: ws.userId
        });
```

#### After (add `metrics.recordEvent(...)`)
```js
        if (room.processedOperations.has(message.operationId)) {
            const recordedVersion = room.processedOperations.get(message.operationId);
            metrics.recordEvent("duplicate");
            logSyncEvent("duplicate", {
```
```js
        metrics.recordEvent("accepted");
        logSyncEvent("accepted", {
            documentId: room.documentId,
            operationId: message.operationId,
            version: nextVersion,
            type: message.type,
            userId: ws.userId
        });
```

---

### 3.4 Authenticate WS Handshake, Enforce `maxPayload`, and Record Errors/Connections (Lines 615–845)

#### Before (Lines 615–660)
```js
export function initializeWebSocket(server) {
    const wss = new WebSocketServer({
        server,
        path: "/ws",
        maxPayload: 1024 * 1024
    });

    const heartbeatInterval = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.isAlive) {
                ws.terminate();
                continue;
            }

            ws.isAlive = false;
            ws.ping();
        }
    }, 30_000);

    wss.on("connection", (ws, request) => {
        const url = new URL(
            request.url,
            "http://localhost"
        );

        const userId = url.searchParams.get("userId");

        if (!MOCK_USERS.has(userId)) {
            ws.close(1008, "Unauthorized");
            return;
        }

        ws.userId = userId;
        ws.room = null;

        ws.isAlive = true;

        console.log(`Connected: ${userId}`);
```

#### After
```js
export function initializeWebSocket(server) {
    const wss = new WebSocketServer({
        server,
        path: "/ws",
        maxPayload: 256 * 1024 // 256 KB strict WebSocket message limit
    });

    const heartbeatInterval = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.isAlive) {
                ws.terminate();
                continue;
            }

            ws.isAlive = false;
            ws.ping();
        }
    }, 30_000);

    wss.on("connection", (ws, request) => {
        const url = new URL(
            request.url,
            "http://localhost"
        );

        const token = url.searchParams.get("token");
        const payload = verifyAuthToken(token);

        if (!payload) {
            metrics.authFailed();
            ws.close(1008, "Unauthorized");
            return;
        }

        ws.userId = payload.sub;
        ws.username = payload.username;
        ws.room = null;
        ws.isAlive = true;

        metrics.connectionOpened();
        console.log(`Connected: ${ws.username} (${ws.userId})`);
```

Also update the `room.join`, `cursor.move`, `catch`, and `close` blocks inside `initializeWebSocket`:

1. Inside `if (message.type === "room.join")` when `!room` (around line 696):
```js
                    if (!room) {
                        metrics.unauthorizedRoomJoin();
                        throw new Error("Document not found or inaccessible");
                    }
```
And change the join log (`${userId} joined ${documentId}` -> `${ws.username} joined ${documentId}`) on line 743 so it doesn't reference the removed `userId` variable!

2. Inside `if (message.type === "cursor.move")` (around line 785):
```js
                    if (
                        !message.payload ||
                        typeof message.payload !== "object" ||
                        Array.isArray(message.payload)
                    ) {
                        throw new Error("Invalid cursor payload");
                    }

                    const x = message.payload.x;
                    const y = message.payload.y;

                    if (!isNumber(x) || !isNumber(y)) {
                        throw new Error("Invalid cursor coordinates");
                    }

                    metrics.recordEvent("cursor");
```
*(Also pass `ws.username` or keep `ws.userId` in `cursor.moved` and `onlineUsers` — keeping `ws.userId` ensures duplicate-tab tracking matches MongoDB IDs).*

3. Inside `catch (error)` (around line 817):
```js
            } catch (error) {
                metrics.recordEvent("rejected");
                metrics.recordError(error.message);
                logSyncEvent("rejected", {
                    documentId: ws.room?.documentId ?? null,
                    userId: ws.userId,
                    reason: error.message
                });
```

4. Inside `ws.on("close")` (around line 834):
```js
        ws.on("close", () => {
            metrics.connectionClosed();
            leaveRoom(ws);
        });
```

5. Inside `ws.on("error")` (around line 838):
```js
        ws.on("error", error => {
            metrics.recordError(error.message);
            console.error(
                "WebSocket connection error:",
                error.message
            );
        });
```

---

## Part 4 — Frontend Auth Integration

### 4.1 Create `frontend/src/api/auth.ts`

Using `sessionStorage` instead of `localStorage` lets you log in as **Alice in Tab 1** and **Bob in Tab 2** on the same browser:

```ts
export type AuthUser = {
    id: string;
    username: string;
};

export type AuthResponse = {
    token: string;
    user: AuthUser;
};

const TOKEN_KEY = "ws_auth_token";
const USER_KEY = "ws_auth_user";

export function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return import.meta.env.VITE_API_URL || "http://localhost:8001";
}

export function getAuthToken(): string | null {
    return sessionStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): AuthUser | null {
    const raw = sessionStorage.getItem(USER_KEY);
    if (!raw) return null;
    try {
        return JSON.parse(raw) as AuthUser;
    } catch {
        return null;
    }
}

export function saveAuthSession(data: AuthResponse) {
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(USER_KEY, JSON.stringify(data.user));
}

export function clearAuthSession() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
}

async function authRequest(path: string, username: string, password: string): Promise<AuthResponse> {
    const response = await fetch(`${getApiUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(data.error || `Authentication failed (${response.status})`);
    }

    saveAuthSession(data as AuthResponse);
    return data as AuthResponse;
}

export function signup(username: string, password: string) {
    return authRequest("/auth/signup", username, password);
}

export function login(username: string, password: string) {
    return authRequest("/auth/login", username, password);
}
```

---

### 4.2 Update `frontend/src/api/documents.ts`

#### Before (Lines 1–38)
```ts
import type { CanvasDocument } from "../types";

const DEFAULT_API_URL = import.meta.env.VITE_API_URL || "http://localhost:8001";

function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return DEFAULT_API_URL;
}

export class ApiError extends Error {
    status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
}

export function getCurrentUserId(): string {
    return (
        new URLSearchParams(window.location.search).get("userId") ||
        "user-123"
    );
}

function getHeaders() {
    return {
        "Content-Type": "application/json",
        "x-user-id": getCurrentUserId(),
    };
}
```

#### After
```ts
import type { CanvasDocument } from "../types";
import { getApiUrl, getAuthToken } from "./auth";

export class ApiError extends Error {
    status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
}

function getHeaders() {
    const token = getAuthToken();
    return {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
}
```

---

### 4.3 Update `frontend/src/api/websocket.ts`

#### Before (Lines 1–28)
```ts
import { getCurrentUserId } from "./documents";

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:8001/ws";

export function createSocket(documentId: string, userId = getCurrentUserId()) {
    const params = new URLSearchParams(window.location.search);
    const wsPort = params.get("wsPort");
    const wsUrl =
        params.get("wsUrl") ||
        (wsPort ? `ws://localhost:${wsPort}/ws` : WS_URL);

    const socket = new WebSocket(
        `${wsUrl}?userId=${encodeURIComponent(userId)}`
    );
```

#### After
```ts
const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:8001/ws";

export function createSocket(documentId: string, token: string) {
    const params = new URLSearchParams(window.location.search);
    const wsPort = params.get("wsPort");
    const wsUrl =
        params.get("wsUrl") ||
        (wsPort ? `ws://localhost:${wsPort}/ws` : WS_URL);

    const socket = new WebSocket(
        `${wsUrl}?token=${encodeURIComponent(token)}`
    );
```

---

### 4.4 Create `frontend/src/components/AuthOverlay.tsx`

Create [`frontend/src/components/AuthOverlay.tsx`](frontend/src/components/AuthOverlay.tsx):

```tsx
import { useState } from "react";
import type { FormEvent } from "react";
import { login, signup, type AuthUser } from "../api/auth";

type AuthOverlayProps = {
    onAuthenticated: (token: string, user: AuthUser) => void;
};

export default function AuthOverlay({ onAuthenticated }: AuthOverlayProps) {
    const [mode, setMode] = useState<"login" | "signup">("login");
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);

    async function handleSubmit(e: FormEvent) {
        e.preventDefault();
        setError("");
        setLoading(true);
        try {
            const res =
                mode === "signup"
                    ? await signup(username, password)
                    : await login(username, password);
            onAuthenticated(res.token, res.user);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Authentication failed");
        } finally {
            setLoading(false);
        }
    }

    return (
        <div
            style={{
                position: "fixed",
                inset: 0,
                zIndex: 100,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "rgba(0, 0, 0, 0.85)",
            }}
        >
            <form
                onSubmit={handleSubmit}
                style={{
                    width: "340px",
                    padding: "24px",
                    borderRadius: "12px",
                    background: "#16161a",
                    border: "1px solid #2b2b34",
                    color: "#f8fafc",
                    display: "flex",
                    flexDirection: "column",
                    gap: "12px",
                }}
            >
                <h2 style={{ margin: 0, fontSize: "18px" }}>
                    {mode === "login" ? "Sign in to Workspace" : "Create Account"}
                </h2>

                <input
                    type="text"
                    placeholder="Username (e.g. alice)"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    minLength={3}
                    style={{ padding: "10px", borderRadius: "8px", border: "1px solid #333", background: "#0e0e11", color: "#fff" }}
                />

                <input
                    type="password"
                    placeholder="Password (min 6 chars)"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={6}
                    style={{ padding: "10px", borderRadius: "8px", border: "1px solid #333", background: "#0e0e11", color: "#fff" }}
                />

                {error && (
                    <div style={{ color: "#f87171", fontSize: "13px" }}>{error}</div>
                )}

                <button
                    type="submit"
                    disabled={loading}
                    style={{ padding: "10px", borderRadius: "8px", border: "none", background: "#6366f1", color: "#fff", cursor: "pointer", fontWeight: 600 }}
                >
                    {loading ? "Please wait..." : mode === "login" ? "Sign In" : "Sign Up"}
                </button>

                <button
                    type="button"
                    onClick={() => {
                        setMode((m) => (m === "login" ? "signup" : "login"));
                        setError("");
                    }}
                    style={{ background: "none", border: "none", color: "#94a3b8", cursor: "pointer", fontSize: "13px" }}
                >
                    {mode === "login" ? "Need an account? Sign up" : "Already have an account? Sign in"}
                </button>
            </form>
        </div>
    );
}
```

---

### 4.5 Update `frontend/src/components/Toolbar.tsx`

#### Before (Lines 38–60 and 214–228)
```tsx
  currentUserId: string;
  onSwitchUser: (userId: string) => void;
}
```
```tsx
      <div className="top-right-panel">
        <select
          className="user-switcher"
          value={currentUserId}
          onChange={(e) => onSwitchUser(e.target.value)}
          aria-label="Switch mock user"
          title="Switch active mock user"
        >
          <option value="user-123">user-123</option>
          <option value="user-456">user-456</option>
        </select>
```

#### After
```tsx
  currentUsername: string;
  onLogout: () => void;
}
```
(Replace `currentUserId` / `onSwitchUser` in the `Toolbar` props destructuring on lines 57–58 as well, then replace the `<select>` on lines 216–226):
```tsx
      <div className="top-right-panel">
        <span className="user-switcher" style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
          <span>@{currentUsername}</span>
          <button
            type="button"
            className="mode-toggle-link"
            onClick={onLogout}
            title="Log out"
          >
            (logout)
          </button>
        </span>
```

---

### 4.6 Update `frontend/src/App.tsx`

1. **Imports (Lines 27–40):** Replace `getCurrentUserId` with auth helpers and import `AuthOverlay`:
```tsx
import {
  ApiError,
  listDocuments,
  createDocument,
  fetchDocument,
} from "./api/documents";
import {
  getAuthToken,
  getStoredUser,
  clearAuthSession,
  type AuthUser,
} from "./api/auth";
import { createSocket } from "./api/websocket";
import AuthOverlay from "./components/AuthOverlay";
```

2. **Auth State (Lines 58–62):** Replace `currentUserId` state:
```tsx
  const [authToken, setAuthToken] = useState<string | null>(() => getAuthToken());
  const [authUser, setAuthUser] = useState<AuthUser | null>(() => getStoredUser());
```

3. **Effects (`resolveDocument` & `syncAndConnect`, Lines 556–700):**
   - At the top of both effects: `if (!authToken) return;` (and in `resolveDocument`, `if (!authToken || documentId) return;`).
   - Add `authToken` to both `useEffect` dependency arrays.
   - If `error instanceof ApiError && error.status === 401`, call `handleLogout()` so expired tokens prompt login cleanly.
   - Change `createSocket(activeDocId, currentUserId)` (Line 667) to `createSocket(activeDocId, authToken)`.
   - Remove `nextUrl.searchParams.set("userId", currentUserId);` (Line 584).

4. **Replace `handleSwitchUser` (Lines 815–833) with `handleLogout` & `handleAuthenticated`:**
```tsx
  function handleAuthenticated(token: string, user: AuthUser) {
    setAuthToken(token);
    setAuthUser(user);
    setConnectionStatus("connecting");
    setWsMessage("");
  }

  function handleLogout() {
    clearAuthSession();
    socketRef.current?.close();
    socketRef.current = null;
    setAuthToken(null);
    setAuthUser(null);
    setDocumentId(null);
    setDocumentTitle("");
    setShapes([]);
    setSelectedId(null);
    setOnlineUsers([]);
    setRemoteCursors({});
    setRoomJoined(false);
    setWsMessage("");
  }
```

5. **Render (Line 1689–1700):** Pass `currentUsername={authUser?.username ?? "guest"}` and `onLogout={handleLogout}` to `<Toolbar />`, and render `{(!authToken || !authUser) && <AuthOverlay onAuthenticated={handleAuthenticated} />}` right inside the root container.

---

## Part 5 — Repeatable Automated Tests (`tests/document.tests.js` & `tests/collaboration.tests.js`)

### 5.1 Update `tests/document.tests.js`

Because routes now require `Authorization: Bearer <token>`, register users in `beforeEach` via `POST /auth/signup` and pass `.set("Authorization", `Bearer ${aliceToken}`)`:

```js
// Add to imports at the top of tests/document.tests.js
import User from "../backend/models/user.model.js";

let aliceToken;
let bobToken;
let aliceId;
let bobId;

beforeEach(async () => {
    await Document.deleteMany({});
    await User.deleteMany({});

    const aliceRes = await request(app)
        .post("/auth/signup")
        .send({ username: "alice", password: "password123" });
    aliceToken = aliceRes.body.token;
    aliceId = aliceRes.body.user.id;

    const bobRes = await request(app)
        .post("/auth/signup")
        .send({ username: "bob", password: "password123" });
    bobToken = bobRes.body.token;
    bobId = bobRes.body.user.id;
});
```
Then update existing requests in `tests/document.tests.js` to include `.set("Authorization", `Bearer ${aliceToken}`)` (and use `aliceId` / `bobId` instead of hardcoded `"user-123"` / `"user-456"`), and add a `401` test for unauthenticated requests (`GET /documents` without `Authorization` -> `401`).

---

### 5.2 Create `tests/collaboration.tests.js`

Create [`tests/collaboration.tests.js`](tests/collaboration.tests.js) to test **unauthorized access, malformed messages, payload limits, duplicate operations, reconnects, concurrent multi-client edits, and metrics**:

```js
import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import mongoose from "mongoose";
import request from "supertest";
import WebSocket from "ws";
import { MongoMemoryServer } from "mongodb-memory-server";

import app from "../backend/app.js";
import Document from "../backend/models/document.model.js";
import User from "../backend/models/user.model.js";
import { initializeWebSocket } from "../backend/websocket/websocketServer.js";
import { metrics } from "../backend/utils/metrics.js";

let mongoServer;
let httpServer;
let wss;
let baseUrl;
let wsUrl;

async function signup(username, password = "password123") {
    const res = await request(app)
        .post("/auth/signup")
        .send({ username, password });
    assert.equal(res.status, 201);
    return res.body;
}

function connectWs(token) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
        const queue = [];
        const waiters = [];
        ws.on("message", (data) => {
            const msg = JSON.parse(data.toString());
            if (waiters.length) waiters.shift()(msg);
            else queue.push(msg);
        });
        ws.nextMsg = (ms = 2000) =>
            new Promise((res, rej) => {
                if (queue.length) return res(queue.shift());
                const timer = setTimeout(() => rej(new Error("WS message timeout")), ms);
                waiters.push((m) => { clearTimeout(timer); res(m); });
            });
        ws.on("open", () => resolve(ws));
        ws.on("error", reject);
    });
}

before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: "collab_auth_test" });

    httpServer = createServer(app);
    wss = initializeWebSocket(httpServer);
    await new Promise((r) => httpServer.listen(0, r));
    const port = httpServer.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws`;
});

beforeEach(async () => {
    await Document.deleteMany({});
    await User.deleteMany({});
    metrics.reset();
});

after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(r));
    await new Promise((r) => httpServer.close(r));
    await mongoose.disconnect();
    await mongoServer.stop();
});

test("rejects unauthenticated REST and WebSocket access", async () => {
    const restRes = await request(app).get("/documents");
    assert.equal(restRes.status, 401);

    const closeCode = await new Promise((resolve) => {
        const ws = new WebSocket(`${wsUrl}?token=bad.jwt.token`);
        ws.on("close", (code) => resolve(code));
    });
    assert.equal(closeCode, 1008);

    const metricsRes = await request(app).get("/metrics");
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.body.authFailures, 2);
});

test("verifies document membership before allowing room.join", async () => {
    const alice = await signup("alice");
    const bob = await signup("bob");

    const docRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ title: "Private Board" });
    const docId = docRes.body._id;

    const bobWs = await connectWs(bob.token);
    bobWs.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const err = await bobWs.nextMsg();
    assert.equal(err.type, "error");
    assert.match(err.payload.message, /inaccessible/i);

    // Owner invites Bob -> now Bob can join
    const shareRes = await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "bob" });
    assert.equal(shareRes.status, 200);

    bobWs.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const joined = await bobWs.nextMsg();
    assert.equal(joined.type, "room.joined");
    bobWs.close(1000);
});

test("rejects malformed messages and oversized payloads", async () => {
    const alice = await signup("alice");
    const docRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ title: "Validation Board" });
    const docId = docRes.body._id;

    const ws = await connectWs(alice.token);
    ws.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    await ws.nextMsg();

    // 1. Non-JSON text
    ws.send("not-json");
    assert.equal((await ws.nextMsg()).type, "error");

    // 2. Binary frame
    ws.send(Buffer.from("hello"));
    assert.equal((await ws.nextMsg()).type, "error");

    // 3. Oversized text shape (> 5000 chars)
    ws.send(JSON.stringify({
        type: "element.created",
        operationId: "huge-text",
        baseVersion: 0,
        payload: { element: { id: "t1", type: "text", x: 0, y: 0, text: "a".repeat(5001) } }
    }));
    assert.equal((await ws.nextMsg()).type, "error");

    ws.close(1000);
});

test("handles duplicate operations, reconnect catch-up, and 3-client concurrent edits", async () => {
    const alice = await signup("alice");
    const bob = await signup("bob");
    const carol = await signup("carol");

    const docRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ title: "Team Board" });
    const docId = docRes.body._id;

    await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "bob" });
    await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "carol" });

    const [wsA, wsB, wsC] = await Promise.all([
        connectWs(alice.token),
        connectWs(bob.token),
        connectWs(carol.token)
    ]);

    wsA.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    await wsA.nextMsg();
    wsB.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    await wsB.nextMsg();
    await wsA.nextMsg(); // user.joined bob
    wsC.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    await wsC.nextMsg();
    await wsA.nextMsg(); // user.joined carol
    await wsB.nextMsg(); // user.joined carol

    // Create R1 and C1
    wsA.send(JSON.stringify({
        type: "element.created",
        operationId: "op-r1",
        baseVersion: 0,
        payload: { element: { id: "R1", type: "rectangle", x: 10, y: 10, width: 40, height: 40 } }
    }));
    assert.equal((await wsA.nextMsg()).payload.version, 1);
    await wsB.nextMsg();
    await wsC.nextMsg();

    // Duplicate operationId retry
    wsA.send(JSON.stringify({
        type: "element.created",
        operationId: "op-r1",
        baseVersion: 0,
        payload: { element: { id: "R1", type: "rectangle", x: 10, y: 10, width: 40, height: 40 } }
    }));
    const dupAck = await wsA.nextMsg();
    assert.equal(dupAck.type, "operation.ack");
    assert.equal(dupAck.payload.version, 1);

    // Concurrent edits to same shape R1 -> first wins, second rejected as stale
    wsB.send(JSON.stringify({
        type: "element.updated",
        operationId: "bob-r1",
        baseVersion: 1,
        payload: { element: { id: "R1", type: "rectangle", x: 200, y: 200, width: 40, height: 40 } }
    }));
    wsC.send(JSON.stringify({
        type: "element.updated",
        operationId: "carol-r1",
        baseVersion: 1,
        payload: { element: { id: "R1", type: "rectangle", x: 300, y: 300, width: 40, height: 40 } }
    }));
    assert.equal((await wsB.nextMsg()).payload.version, 2);
    await wsA.nextMsg();
    await wsC.nextMsg(); // Bob's v2 broadcast
    const carolErr = await wsC.nextMsg();
    assert.equal(carolErr.type, "error");

    // Carol disconnects, Alice creates C1, Carol reconnects and receives C1 in room.joined
    wsC.close(1000);
    await wsA.nextMsg(); // user.left carol
    await wsB.nextMsg();

    wsA.send(JSON.stringify({
        type: "element.created",
        operationId: "op-c1",
        baseVersion: 2,
        payload: { element: { id: "C1", type: "circle", x: 50, y: 50, radius: 20 } }
    }));
    assert.equal((await wsA.nextMsg()).payload.version, 3);
    await wsB.nextMsg();

    const wsC2 = await connectWs(carol.token);
    wsC2.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const rejoined = await wsC2.nextMsg();
    assert.equal(rejoined.payload.version, 3);
    assert.equal(rejoined.payload.canvas.shapes.length, 2);

    // Check metrics endpoint
    const metricsRes = await fetch(`${baseUrl}/metrics`).then((r) => r.json());
    assert.equal(metricsRes.activeConnections, 3);
    assert.ok(metricsRes.eventsAccepted >= 3);
    assert.equal(metricsRes.eventsDuplicate, 1);
    assert.ok(metricsRes.eventsPerMinute >= 4);

    wsA.close(1000);
    wsB.close(1000);
    wsC2.close(1000);
});
```

Run all tests when done:
```bash
npm test
```
