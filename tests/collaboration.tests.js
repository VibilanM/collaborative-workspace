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

test("rejects unauthenticated REST and WebSocket access and tracks authFailures", async () => {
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

test("supports signup/login and verifies document membership before joining rooms", async () => {
    const alice = await signup("alice");
    const bob = await signup("bob");

    const loginRes = await request(app)
        .post("/auth/login")
        .send({ username: "alice", password: "password123" });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.body.token);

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

    const shareRes = await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "bob" });
    assert.equal(shareRes.status, 200);
    assert.equal(shareRes.body.collaboratorDetails[0].status, "invited");
    assert.equal(shareRes.body.collaboratorDetails[0].username, "bob");

    // Invited user cannot join WebSocket room before accepting
    bobWs.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const inviteErr = await bobWs.nextMsg();
    assert.equal(inviteErr.type, "error");
    assert.match(inviteErr.payload.message, /accept/i);

    const acceptRes = await request(app)
        .post(`/documents/${docId}/collaborators/accept`)
        .set("Authorization", `Bearer ${bob.token}`);
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.body.collaboratorDetails[0].status, "accepted");
    assert.equal(acceptRes.body.collaboratorDetails[0].role, "editor");

    bobWs.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const joined = await bobWs.nextMsg();
    assert.equal(joined.type, "room.joined");
    bobWs.close(1000);
});

test("rejects malformed messages and enforces payload limits", async () => {
    const alice = await signup("alice");
    const docRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ title: "Validation Board" });
    const docId = docRes.body._id;

    const ws = await connectWs(alice.token);
    ws.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    await ws.nextMsg();

    ws.send("not-json");
    assert.equal((await ws.nextMsg()).type, "error");

    ws.send(Buffer.from("hello"));
    assert.equal((await ws.nextMsg()).type, "error");

    ws.send(JSON.stringify({ type: "unknown.event", payload: {} }));
    assert.equal((await ws.nextMsg()).type, "error");

    ws.send(JSON.stringify({
        type: "element.created",
        operationId: "huge-text",
        baseVersion: 0,
        payload: { element: { id: "t1", type: "text", x: 0, y: 0, text: "a".repeat(5001) } }
    }));
    assert.equal((await ws.nextMsg()).type, "error");

    ws.close(1000);
});

test("handles duplicate operations, reconnect catch-up, 3-client concurrency, and metrics", async () => {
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
    await request(app)
        .post(`/documents/${docId}/collaborators/accept`)
        .set("Authorization", `Bearer ${bob.token}`);
    await request(app)
        .post(`/documents/${docId}/collaborators/accept`)
        .set("Authorization", `Bearer ${carol.token}`);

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
    await wsC.nextMsg();
    const carolErr = await wsC.nextMsg();
    assert.equal(carolErr.type, "error");

    // Carol disconnects, Alice adds C1, Carol reconnects and receives full snapshot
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

    const metricsRes = await fetch(`${baseUrl}/metrics`).then((r) => r.json());
    assert.equal(metricsRes.activeConnections, 3);
    assert.ok(metricsRes.eventsAccepted >= 3);
    assert.equal(metricsRes.eventsDuplicate, 1);
    assert.ok(metricsRes.eventsPerMinute >= 4);

    wsA.close(1000);
    wsB.close(1000);
    wsC2.close(1000);
});


test("enforces owner, editor, and viewer permissions and includes usernames in presence/cursors", async () => {
    const alice = await signup("alice");
    const bob = await signup("bob");
    const carol = await signup("carol");

    const docRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ title: "RBAC Board" });
    const docId = docRes.body._id;
    assert.equal(docRes.body.myRole, "owner");

    // Invite bob as editor and carol as viewer
    const bobInvite = await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "bob", role: "editor" })
        .expect(200);
    assert.equal(bobInvite.body.collaboratorDetails[0].status, "invited");

    await request(app)
        .post(`/documents/${docId}/collaborators`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ username: "carol", role: "viewer" })
        .expect(200);

    await request(app)
        .post(`/documents/${docId}/collaborators/accept`)
        .set("Authorization", `Bearer ${bob.token}`)
        .expect(200);
    await request(app)
        .post(`/documents/${docId}/collaborators/accept`)
        .set("Authorization", `Bearer ${carol.token}`)
        .expect(200);

    // Editor & Viewer cannot rename or delete (403)
    await request(app)
        .patch(`/documents/${docId}`)
        .set("Authorization", `Bearer ${bob.token}`)
        .send({ title: "Hijack" })
        .expect(403);

    await request(app)
        .delete(`/documents/${docId}`)
        .set("Authorization", `Bearer ${carol.token}`)
        .expect(403);

    // Viewer cannot PATCH canvas (403)
    await request(app)
        .patch(`/documents/${docId}/canvas`)
        .set("Authorization", `Bearer ${carol.token}`)
        .send({ version: 1, shapes: [] })
        .expect(403);

    const [wsA, wsB, wsC] = await Promise.all([
        connectWs(alice.token),
        connectWs(bob.token),
        connectWs(carol.token)
    ]);

    wsA.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const joinA = await wsA.nextMsg();
    assert.equal(joinA.payload.myRole, "owner");
    assert.equal(joinA.payload.onlineUsers[0].username, "alice");

    wsB.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const joinB = await wsB.nextMsg();
    assert.equal(joinB.payload.myRole, "editor");
    const bobJoinedOnA = await wsA.nextMsg();
    assert.equal(bobJoinedOnA.payload.username, "bob");

    wsC.send(JSON.stringify({ type: "room.join", payload: { documentId: docId } }));
    const joinC = await wsC.nextMsg();
    assert.equal(joinC.payload.myRole, "viewer");
    await wsA.nextMsg(); // user.joined carol
    await wsB.nextMsg(); // user.joined carol

    // Cursor move includes username
    wsB.send(JSON.stringify({ type: "cursor.move", payload: { x: 100, y: 200 } }));
    const cursorOnA = await wsA.nextMsg();
    assert.equal(cursorOnA.type, "cursor.moved");
    assert.equal(cursorOnA.payload.username, "bob");
    await wsC.nextMsg();

    // Viewer cannot draw over WebSocket
    wsC.send(JSON.stringify({
        type: "element.created",
        operationId: "viewer-try",
        baseVersion: 0,
        payload: { element: { id: "v1", type: "rectangle", x: 0, y: 0, width: 20, height: 20 } }
    }));
    const viewerErr = await wsC.nextMsg();
    assert.equal(viewerErr.type, "error");
    assert.match(viewerErr.payload.message, /viewer/i);

    // Owner downgrades bob to viewer live -> bob receives role.updated and can no longer draw
    await request(app)
        .patch(`/documents/${docId}/collaborators/${bob.user.id}`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ role: "viewer" })
        .expect(200);

    const roleMsg = await wsB.nextMsg();
    assert.equal(roleMsg.type, "role.updated");
    assert.equal(roleMsg.payload.role, "viewer");
    const collabUpdated = await wsB.nextMsg();
    assert.equal(collabUpdated.type, "collaborators.updated");

    wsB.send(JSON.stringify({
        type: "element.created",
        operationId: "bob-downgraded",
        baseVersion: 0,
        payload: { element: { id: "b1", type: "rectangle", x: 0, y: 0, width: 20, height: 20 } }
    }));
    const downgradedErr = await wsB.nextMsg();
    assert.equal(downgradedErr.type, "error");

    wsA.close(1000);
    wsB.close(1000);
    wsC.close(1000);
});
