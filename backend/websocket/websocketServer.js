import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";
import { SERVER_INSTANCE_ID, publishDocumentUpdate } from "../config/redis.js";
import { logSyncEvent } from "../utils/syncLogger.js";
import { verifyAuthToken } from "../utils/authToken.js";
import { metrics } from "../utils/metrics.js";

import Document, { getCollaboratorStatus, getDocumentRole } from "../models/document.model.js";

const rooms = new Map();
const roomLoads = new Map();

function getOnlineUsers(room) {
    return [...room.connectionsByUser.keys()].map((id) => ({
        userId: id,
        username: room.usernamesByUser.get(id) || id
    }));
}

function getUserRole(room, userId) {
    if (!room || !userId) return null;
    if (room.ownerId === userId) return "owner";
    if (!room.collaborators.has(userId)) return null;
    return room.rolesByUser.get(userId) === "viewer" ? "viewer" : "editor";
}

function extractRolesMap(document) {
    const map = new Map();
    const raw = document.collaboratorRoles;
    if (raw instanceof Map) {
        for (const [k, v] of raw.entries()) {
            map.set(k, v === "viewer" ? "viewer" : "editor");
        }
    } else if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            map.set(k, v === "viewer" ? "viewer" : "editor");
        }
    }
    return map;
}

function extractStatusMap(document) {
    const map = new Map();
    const raw = document.collaboratorStatus;
    if (raw instanceof Map) {
        for (const [k, v] of raw.entries()) {
            map.set(k, v === "invited" ? "invited" : "accepted");
        }
    } else if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            map.set(k, v === "invited" ? "invited" : "accepted");
        }
    }
    return map;
}

function addConnectionToRoom(room, ws) {
    const userId = ws.userId;

    let userConnections = room.connectionsByUser.get(userId);

    const isFirstConnection = !userConnections;

    if (!userConnections) {
        userConnections = new Set();
        room.connectionsByUser.set(userId, userConnections);
    }

    room.usernamesByUser.set(userId, ws.username || userId);
    userConnections.add(ws);
    room.clients.add(ws);
    ws.room = room;

    return isFirstConnection;
}

function canAccessRoom(room, userId) {
    if (room.ownerId === userId) return true;
    if (!room.collaborators.has(userId)) return false;
    return room.statusesByUser.get(userId) !== "invited";
}

async function getRoom(documentId, userId) {
    if (rooms.has(documentId)) {
        const existing = rooms.get(documentId);
        if (canAccessRoom(existing, userId)) {
            return existing;
        }

        const doc = await Document.findOne({
            _id: documentId,
            collaborators: userId
        }).select("collaborators collaboratorRoles collaboratorStatus");

        if (doc) {
            existing.collaborators.add(userId);
            existing.rolesByUser.set(userId, getDocumentRole(doc, userId) || "editor");
            existing.statusesByUser.set(userId, getCollaboratorStatus(doc, userId) || "accepted");
            if (getCollaboratorStatus(doc, userId) === "invited") {
                return "invited";
            }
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

        if (getCollaboratorStatus(document, userId) === "invited") {
            return "invited";
        }

        if (rooms.has(documentId)) {
            const existing = rooms.get(documentId);
            if (canAccessRoom(existing, userId)) {
                return existing;
            }
            if ((document.collaborators || []).includes(userId)) {
                existing.collaborators.add(userId);
                existing.rolesByUser.set(userId, getDocumentRole(document, userId) || "editor");
                existing.statusesByUser.set(userId, getCollaboratorStatus(document, userId) || "accepted");
                return existing;
            }
            return null;
        }

        const room = {
            documentId,
            title: document.title,
            ownerId: document.ownerId,
            version: document.version ?? 0,
            collaborators: new Set(document.collaborators || []),
            rolesByUser: extractRolesMap(document),
            statusesByUser: extractStatusMap(document),
            clients: new Set(),
            connectionsByUser: new Map(),
            usernamesByUser: new Map(),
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

function leaveRoom(ws) {
    const room = ws.room;

    if (!room) return;

    const userId = ws.userId;

    room.clients.delete(ws);

    const userConnections = room.connectionsByUser.get(userId);

    if (userConnections) {
        userConnections.delete(ws);

        if (userConnections.size === 0) {
            room.connectionsByUser.delete(userId);
            room.usernamesByUser.delete(userId);

            broadcastToRoom(room, {
                type: "user.left",
                payload: {
                    userId,
                    username: ws.username || userId
                }
            });
        }
    }

    ws.room = null;

    console.log(`Client left document ${room.documentId}`);

    if (room.clients.size === 0) {
        room.saveQueue.finally(() => {
            if (
                room.clients.size === 0 &&
                rooms.get(room.documentId) === room
            ) {
                rooms.delete(room.documentId);
            }
        });
    }
}

function isNumber(value) {
    return (
        typeof value === "number" &&
        Number.isFinite(value)
    );
}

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

    if (shape.type === "rectangle" || shape.type === "diamond") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            isNumber(shape.width) &&
            isNumber(shape.height) &&
            shape.width >= 0 &&
            shape.height >= 0
        );
    }

    if (shape.type === "circle") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            isNumber(shape.radius) &&
            shape.radius >= 0
        );
    }

    if (shape.type === "line" || shape.type === "arrow") {
        return (
            isNumber(shape.x1) &&
            isNumber(shape.y1) &&
            isNumber(shape.x2) &&
            isNumber(shape.y2)
        );
    }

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

    if (
        message.baseVersion !== undefined &&
        (!Number.isInteger(message.baseVersion) || message.baseVersion < 0)
    ) {
        return false;
    }

    if (message.type === "element.created") {
        return isValidShape(message.payload.element);
    }

    if (message.type === "element.updated") {
        return isValidShape(message.payload.element);
    }

    if (message.type === "element.deleted") {
        return (
            typeof message.payload.elementId === "string" &&
            message.payload.elementId.length > 0 &&
            message.payload.elementId.length <= 128
        );
    }

    return false;
}

function sendMessage(ws, message) {
    if (ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify(message));
}

function broadcastToRoom(room, message, sender) {
    for (const client of room.clients) {
        if (client === sender) continue;

        sendMessage(client, message);
    }
}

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

async function processOperation(room, ws, message) {
    const task = room.saveQueue.then(async () => {
        if (room.processedOperations.has(message.operationId)) {
            const recordedVersion = room.processedOperations.get(message.operationId);
            metrics.recordEvent("duplicate");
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

        const targetShapeId = message.type === "element.deleted"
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
                throw new Error("Shape Conflict: shape was modified at a newer version; please resync");
            }
        }

        const nextVersion = room.version + 1;

        let nextShapes;
        try {
            nextShapes = applyOperation(room.shapes, message, nextVersion);
        }
        catch (err) {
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
                room.shapeVersions = new Map(latestShapes.map(shape => [shape.id, typeof shape.version === "number" ? shape.version : 0]));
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
        }
        else {
            room.shapeVersions.set(targetShapeId, nextVersion);
        }

        room.processedOperations.set(message.operationId, nextVersion);
        
        if (room.processedOperations.size > 5000) {
            const oldestKey = room.processedOperations.keys().next().value;
            room.processedOperations.delete(oldestKey);
        }

        metrics.recordEvent("accepted");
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

        const dropVersion = Number(process.env.DROP_BROADCAST_VERSION);
        if (!dropVersion || dropVersion !== nextVersion) {
            broadcastToRoom(room, acceptedOperation, ws);
        }
        else {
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
    });

    room.saveQueue = task.catch(() => { });

    return task;
}

export function syncRoomTitle(documentId, title) {
    const room = rooms.get(documentId);
    if (!room) return;
    room.title = title;
    broadcastToRoom(room, {
        type: "document.renamed",
        payload: {
            documentId,
            title
        }
    });
}

export function syncRoomCollaboratorAccepted(documentId, targetUserId) {
    const room = rooms.get(documentId);
    if (!room) return;
    room.statusesByUser.set(targetUserId, "accepted");
    broadcastToRoom(room, {
        type: "collaborators.updated",
        payload: {
            documentId
        }
    });
}

export function syncRoomCollaborator(documentId, targetUserId, role, status = "accepted") {
    const room = rooms.get(documentId);
    if (!room) return;

    if (role === null) {
        room.collaborators.delete(targetUserId);
        room.rolesByUser.delete(targetUserId);
        room.statusesByUser.delete(targetUserId);

        const userSockets = room.connectionsByUser.get(targetUserId);
        if (userSockets) {
            for (const client of [...userSockets]) {
                sendMessage(client, {
                    type: "access.revoked",
                    payload: {
                        documentId,
                        message: "Your access to this document was removed by the owner."
                    }
                });
                leaveRoom(client);
                client.close(4003, "Access revoked");
            }
        }
        broadcastToRoom(room, {
            type: "collaborators.updated",
            payload: { documentId }
        });
        return;
    }

    room.collaborators.add(targetUserId);
    room.rolesByUser.set(targetUserId, role === "viewer" ? "viewer" : "editor");
    room.statusesByUser.set(targetUserId, status === "invited" ? "invited" : "accepted");

    const userSockets = room.connectionsByUser.get(targetUserId);
    if (userSockets) {
        for (const client of userSockets) {
            sendMessage(client, {
                type: "role.updated",
                payload: {
                    documentId,
                    role: role === "viewer" ? "viewer" : "editor"
                }
            });
        }
    }

    broadcastToRoom(room, {
        type: "collaborators.updated",
        payload: { documentId }
    });
}

export function handleRemoteDocumentEvent(event) {
    if (!event || event.instanceId === SERVER_INSTANCE_ID) {
        return;
    }

    const room = rooms.get(event.documentId);
    if (!room || room.clients.size === 0) {
        return;
    }

    if (event.type === "document.renamed" && typeof event.payload?.title === "string") {
        syncRoomTitle(event.documentId, event.payload.title);
        return;
    }

    if (event.type === "collaborator.updated" && event.payload?.userId) {
        syncRoomCollaborator(
            event.documentId,
            event.payload.userId,
            event.payload.role,
            event.payload.status
        );
        return;
    }

    if (event.type === "collaborator.accepted" && event.payload?.userId) {
        syncRoomCollaboratorAccepted(event.documentId, event.payload.userId);
        return;
    }

    if (event.type === "collaborator.removed" && event.payload?.userId) {
        syncRoomCollaborator(event.documentId, event.payload.userId, null);
        return;
    }

    if (event.type === "cursor.moved") {
        broadcastToRoom(room, {
            type: "cursor.moved",
            payload: event.payload
        });
        return;
    }

    if (
        event.type === "element.created" ||
        event.type === "element.updated" ||
        event.type === "element.deleted"
    ) {
        room.saveQueue = room.saveQueue
            .catch(() => { })
            .then(async () => {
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

                    const latestShapes = latest.canvas?.shapes || [];
                    room.version = latest.version ?? 0;
                    room.shapes = new Map(latestShapes.map(shape => [shape.id, shape]));
                    room.shapeVersions = new Map(
                        latestShapes.map(shape => [
                            shape.id,
                            typeof shape.version === "number" ? shape.version : 0
                        ])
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

                room.shapes = applyOperation(room.shapes, event, event.version);
                if (typeof event.version === "number") {
                    room.version = event.version;
                }
                if (event.type === "element.deleted") {
                    room.shapeVersions.delete(event.payload.elementId);
                }
                else if (typeof event.version === "number") {
                    room.shapeVersions.set(event.payload.element.id, event.version);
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
}

export function initializeWebSocket(server) {
    const wss = new WebSocketServer({
        server,
        path: "/ws",
        maxPayload: 256 * 1024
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

        ws.on("message", async (data, isBinary) => {
            try {
                if (isBinary) {
                    throw new Error("Binary messages unsupported");
                }

                const message = JSON.parse(data.toString());

                if (
                    !message ||
                    typeof message !== "object" ||
                    Array.isArray(message)
                ) {
                    throw new Error("Invalid message format");
                }

                if (message.type === "room.join") {
                    const documentId = message.payload?.documentId;

                    if (
                        typeof documentId !== "string" ||
                        !mongoose.isValidObjectId(documentId)
                    ) {
                        throw new Error("Invalid document ID");
                    }

                    const room = await getRoom(
                        documentId,
                        ws.userId
                    );

                    if (ws.readyState !== WebSocket.OPEN) {
                        return;
                    }

                    if (room === "invited") {
                        throw new Error("Please accept the invitation before opening this document");
                    }

                    if (!room) {
                        metrics.unauthorizedRoomJoin();
                        throw new Error("Document not found or inaccessible");
                    }

                    if (ws.room === room) {
                        sendMessage(ws, {
                            type: "room.joined",
                            payload: {
                                documentId: room.documentId,
                                title: room.title,
                                myRole: getUserRole(room, ws.userId) || "editor",
                                version: room.version,
                                canvas: {
                                    version: 1,
                                    shapes: [...room.shapes.values()]
                                },
                                onlineUsers: getOnlineUsers(room)
                            }
                        });

                        return;
                    }

                    if (ws.room) {
                        leaveRoom(ws);
                    }

                    const isFirstConnection = addConnectionToRoom(room, ws);

                    sendMessage(ws, {
                        type: "room.joined",
                        payload: {
                            documentId: room.documentId,
                            title: room.title,
                            myRole: getUserRole(room, ws.userId) || "editor",
                            version: room.version,
                            canvas: {
                                version: 1,
                                shapes: [...room.shapes.values()]
                            },
                            onlineUsers: getOnlineUsers(room)
                        }
                    });

                    if (isFirstConnection) {
                        broadcastToRoom(
                            room,
                            {
                                type: "user.joined",
                                payload: {
                                    userId: ws.userId,
                                    username: ws.username || ws.userId
                                }
                            },
                            ws
                        );
                    }

                    console.log(
                        `${ws.username} joined ${documentId}`
                    );

                    return;
                }

                if (
                    message.type === "element.created" ||
                    message.type === "element.updated" ||
                    message.type === "element.deleted"
                ) {
                    if (!ws.room) {
                        throw new Error("Join a room first");
                    }

                    if (getUserRole(ws.room, ws.userId) === "viewer") {
                        throw new Error("View-only access: viewers cannot modify this document");
                    }

                    if (!validateOperation(message)) {
                        throw new Error("Invalid operation");
                    }

                    await processOperation(
                        ws.room,
                        ws,
                        message
                    );

                    return;
                }

                if (message.type === "cursor.move") {
                    if (!ws.room) {
                        throw new Error("No room joined");
                    }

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

                    broadcastToRoom(
                        ws.room,
                        {
                            type: "cursor.moved",
                            payload: {
                                userId: ws.userId,
                                username: ws.username || ws.userId,
                                x,
                                y
                            }
                        },
                        ws
                    );

                    publishDocumentUpdate(ws.room.documentId, {
                        source: "websocket",
                        type: "cursor.moved",
                        payload: {
                            userId: ws.userId,
                            username: ws.username || ws.userId,
                            x,
                            y
                        }
                    }).catch((err) => {
                        console.error("Failed to publish cursor to Redis:", err.message);
                    });

                    return;
                }

                throw new Error("Unknown message type");

            } catch (error) {
                metrics.recordEvent("rejected");
                metrics.recordError(error.message);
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
        });

        ws.on("pong", () => {
            ws.isAlive = true;
        });

        ws.on("close", () => {
            metrics.connectionClosed();
            leaveRoom(ws);
        });

        ws.on("error", error => {
            metrics.recordError(error.message);
            console.error(
                "WebSocket connection error:",
                error.message
            );
        });
    });

    wss.on("error", error => {
        console.error("WebSocket server error:", error.message);
    });

    wss.on("close", () => {
        clearInterval(heartbeatInterval);
    });

    return wss;
}