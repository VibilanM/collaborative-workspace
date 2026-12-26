import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";

import app from "../backend/app.js";
import Document from "../backend/models/document.model.js";
import User from "../backend/models/user.model.js";

let mongoServer;
let aliceToken;
let bobToken;
let aliceId;
let bobId;

before(async () => {
    mongoServer = await MongoMemoryServer.create();

    await mongoose.connect(mongoServer.getUri(), {
        dbName: "workspace_test"
    });
});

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

after(async () => {
    await mongoose.disconnect();

    if (mongoServer) {
        await mongoServer.stop();
    }
});

test("GET /documents rejects unauthenticated requests with 401", async () => {
    const response = await request(app).get("/documents");

    assert.equal(response.status, 401);
});

test("POST /documents creates a document", async () => {
    const response = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ title: "My Whiteboard" });

    assert.equal(response.status, 201);
    assert.equal(response.body.title, "My Whiteboard");
    assert.equal(response.body.ownerId, aliceId);
    assert.ok(response.body._id);
});

test("POST /documents rejects an empty title", async () => {
    const response = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ title: "   " });

    assert.equal(response.status, 400);
});

test("GET /documents lists only the current user's documents", async () => {
    await Document.create([
        { title: "Alice board", ownerId: aliceId },
        { title: "Bob board", ownerId: bobId }
    ]);

    const response = await request(app)
        .get("/documents")
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.length, 1);
    assert.equal(response.body[0].title, "Alice board");
});

test("GET /documents/:id retrieves an owned document", async () => {
    const document = await Document.create({
        title: "Board",
        ownerId: aliceId
    });

    const response = await request(app)
        .get(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.title, "Board");
});

test("GET /documents/:id denies access to another user's document", async () => {
    const document = await Document.create({
        title: "Private board",
        ownerId: bobId
    });

    const response = await request(app)
        .get(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 404);
});

test("PATCH /documents/:id renames an owned document", async () => {
    const document = await Document.create({
        title: "Old title",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ title: "New title" });

    assert.equal(response.status, 200);
    assert.equal(response.body.title, "New title");
});

test("PATCH /documents/:id rejects an attempted ownership change", async () => {
    const document = await Document.create({
        title: "My board",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
            title: "Hijacked board",
            ownerId: bobId
        });

    assert.equal(response.status, 400);

    const unchanged = await Document.findById(document._id);
    assert.equal(unchanged.ownerId, aliceId);
    assert.equal(unchanged.title, "My board");
});

test("DELETE /documents/:id deletes an owned document", async () => {
    const document = await Document.create({
        title: "Disposable board",
        ownerId: aliceId
    });

    const response = await request(app)
        .delete(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 204);

    const deleted = await Document.findById(document._id);
    assert.equal(deleted, null);
});

test("DELETE /documents/:id cannot delete another user's document", async () => {
    const document = await Document.create({
        title: "Not my board",
        ownerId: bobId
    });

    const response = await request(app)
        .delete(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 404);

    const stillExists = await Document.findById(document._id);
    assert.ok(stillExists);
});

test("GET /documents/:id rejects malformed IDs", async () => {
    const response = await request(app)
        .get("/documents/not-a-valid-id")
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(response.status, 400);
});

test("PATCH /documents/:id/canvas saves a valid canvas", async () => {
    const document = await Document.create({
        title: "Canvas Board",
        ownerId: aliceId
    });

    const canvas = {
        version: 1,
        shapes: [
            { id: "shape-1", type: "rectangle", x: 100, y: 80, width: 200, height: 120 },
            { id: "shape-2", type: "circle", x: 400, y: 200, radius: 50 },
            { id: "shape-3", type: "line", x1: 10, y1: 20, x2: 120, y2: 140 }
        ]
    };

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send(canvas);

    assert.equal(response.status, 200);
    assert.equal(response.body.document.canvas.shapes.length, 3);
});

test("PATCH /documents/:id/canvas saves an empty shapes array", async () => {
    const document = await Document.create({
        title: "Empty Canvas",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ version: 1, shapes: [] });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.document.canvas.shapes, []);
});

test("PATCH /documents/:id/canvas rejects an unsupported shape type", async () => {
    const document = await Document.create({
        title: "Unsupported Shape",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
            version: 1,
            shapes: [{ id: "shape-bad", type: "star", x: 10, y: 10 }]
        });

    assert.equal(response.status, 400);
});

test("PATCH /documents/:id/canvas rejects duplicate shape IDs", async () => {
    const document = await Document.create({
        title: "Duplicate IDs",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
            version: 1,
            shapes: [
                { id: "dup-1", type: "rectangle", x: 0, y: 0, width: 10, height: 10 },
                { id: "dup-1", type: "circle", x: 20, y: 20, radius: 5 }
            ]
        });

    assert.equal(response.status, 400);
});

test("PATCH /documents/:id/canvas rejects negative rectangle dimensions", async () => {
    const document = await Document.create({
        title: "Negative Rect",
        ownerId: aliceId
    });

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
            version: 1,
            shapes: [
                { id: "neg-1", type: "rectangle", x: 0, y: 0, width: -50, height: 20 }
            ]
        });

    assert.equal(response.status, 400);
});

test("PATCH /documents/:id/canvas rejects an invalid document ID", async () => {
    const response = await request(app)
        .patch("/documents/not-a-valid-id/canvas")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ version: 1, shapes: [] });

    assert.equal(response.status, 400);
});

test("PATCH /documents/:id/canvas returns 404 for another user's document", async () => {
    const document = await Document.create({
        title: "Other User Board",
        ownerId: bobId,
        canvas: {
            version: 1,
            shapes: [{ id: "orig-1", type: "circle", x: 50, y: 50, radius: 20 }]
        }
    });

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ version: 1, shapes: [] });

    assert.equal(response.status, 404);

    const unchanged = await Document.findById(document._id);
    assert.equal(unchanged.canvas.shapes.length, 1);
    assert.equal(unchanged.canvas.shapes[0].id, "orig-1");
});

test("GET /documents/:id retrieves previously saved canvas", async () => {
    const document = await Document.create({
        title: "Reload Board",
        ownerId: aliceId
    });

    const shapes = [
        { id: "r-1", type: "rectangle", x: 10, y: 20, width: 100, height: 60 }
    ];

    const saveResponse = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ version: 1, shapes });

    assert.equal(saveResponse.status, 200);

    const getResponse = await request(app)
        .get(`/documents/${document._id}`)
        .set("Authorization", `Bearer ${aliceToken}`);

    assert.equal(getResponse.status, 200);
    assert.equal(getResponse.body.canvas.version, 1);
    assert.deepEqual(getResponse.body.canvas.shapes, shapes);
});

test("PATCH /documents/:id/canvas rejects more than 5,000 shapes", async () => {
    const document = await Document.create({
        title: "Too Many Shapes",
        ownerId: aliceId
    });

    const shapes = Array.from({ length: 5001 }, (_, i) => ({
        id: `s-${i}`,
        type: "line",
        x1: 0,
        y1: 0,
        x2: 10,
        y2: 10
    }));

    const response = await request(app)
        .patch(`/documents/${document._id}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ version: 1, shapes });

    assert.equal(response.status, 400);
});

test("Canvas persists across MongoDB disconnect and reconnect", async () => {
    const createRes = await request(app)
        .post("/documents")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ title: "Persistence Check" });

    assert.equal(createRes.status, 201);
    const docId = createRes.body._id;

    const canvasPayload = {
        version: 1,
        shapes: [
            { id: "persist-rect", type: "rectangle", x: 25, y: 35, width: 150, height: 90 },
            { id: "persist-circle", type: "circle", x: 220, y: 180, radius: 40 }
        ]
    };

    const saveRes = await request(app)
        .patch(`/documents/${docId}/canvas`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send(canvasPayload);

    assert.equal(saveRes.status, 200);

    const initialDoc = await Document.findById(docId).lean();
    assert.equal(initialDoc.canvas.version, 1);
    assert.deepEqual(initialDoc.canvas.shapes, canvasPayload.shapes);

    await mongoose.disconnect();
    await mongoose.connect(mongoServer.getUri(), {
        dbName: "workspace_test"
    });

    const reloadedDoc = await Document.findById(docId).lean();
    assert.equal(reloadedDoc.canvas.version, 1);
    assert.deepEqual(reloadedDoc.canvas.shapes, canvasPayload.shapes);
});
