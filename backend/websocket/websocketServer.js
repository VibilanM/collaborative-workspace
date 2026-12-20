import { WebSocketServer, WebSocket } from "ws";
import mongoose from "mongoose";

import Document from "../models/document.model.js";

const rooms = new Map();
const roomLoads = new Map();

const MOCK_USERS = new Set([
    "user-123",
    "user-456"
]);

async function getRoom(documentId, ownerId) {
    if (roomLoads.has(documentId)) {
        return rooms.get(documentId);
    }

    if (roomLoads.has(documentId)) {
        return roomLoads.get(documentId);
    }

    const loading = (async () => {
        const document = await Document.findOne({
            _id: documentId,
            ownerId
        });

        if (!document) {
            return null;
        }

        const room = {
            documentId,
            ownerId,
            clients: new Set(),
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

    roomLoads.set(documentId, loading);

    try {
        return await loading;
    }
    finally {
        roomLoads.delete(documentId);
    }
}

function leaveRoom(ws) {
    const room = ws.room;

    if (!room) return;

    room.clients.delete(ws);
    ws.room = null;

    console.log(`Client left document ${room.documentId}`);

    room.saveQueue.finally(() => {
        if (
            room.clients.size === 0 &&
            room.get(room.documentId) === room
        ) {
            rooms.delete(room.documentId);
        }
    });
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
        typeof shape.id !== "string" ||
        shape.id.length === 0
    ) {
        return false;
    }

    if (shape.type === "rectangle") {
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

    if (shape.type === "line") {
        return (
            isNumber(shape.x1) &&
            isNumber(shape.y1) &&
            isNumber(shape.x2) &&
            isNumber(shape.y2)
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

    if (message.type === "element.created") {
        return isValidShape(message.payload.element);
    }

    if (message.type === "element.updated") {
        return isValidShape(message.payload.element);
    }

    if (message.type === "element.deleted") {
        return (
            typeof message.payload.elementId === "string" &&
            message.payload.elementId.length > 0 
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

function applyOperation(shapes, message) {
    const nextShapes = new Map(shapes);

    switch (message.type) {
        case "element.created": {
            const element = message.payload.element;

            if (nextShapes.has(element.id)) {
                throw new Error("Element already exists");
            }

            nextShapes.set(element.id, element);
            break;
        }

        case "element.updated": {
            const element = message.payload.element;

            if (!nextShapes.has(element.id)) {
                throw new Error("Element does not exist");
            }

            nextShapes.set(element.id, element);
            break;
        }
        
        case "element.deleted": {
            const element = message.payload.element;

            if (!nextShapes.has(element.id)) {
                throw new Error("Element does not exist");
            }

            nextShapes.delete(elementId);
            break;
        }
    }

    return nextShapes;
}

export function initializeWebSocket(server) {
    const wss = new WebSocketServer({
        server,
        path: "/ws",
        maxPayload: 1024 * 1024
    });

    wss.on("connection", (ws, request) => {
        console.log("New WebSocket connection");

        ws.on("message", (data, isBinary) => {
            try {
                if (isBinary) {
                    ws.send(JSON.stringify({
                        type: "error",
                        payload: {
                            message: "Binary messages are not supported"
                        }
                    }));
                    return;
                }
                
                const message = JSON.parse(data.toString());

                if (
                    !message ||
                    typeof message !== "object" ||
                    Array.isArray(message) ||
                    message.type !== "echo" ||
                    typeof message.payload?.text !== "string"
                ) {
                    ws.send(JSON.stringify({
                        type: "error",
                        payload: {
                            message: "Invalid message format"
                        }
                    }));
                    return;
                }

                const response = {
                    type: "echo",
                    payload: {
                        text: message.payload.text
                    },
                    timestamp: new Date().toString()
                };

                ws.send(JSON.stringify(response));
            }
            catch(error) {
                console.error("Message processing error:", error)

                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: "error",
                        payload: {
                            message: "Unable to process message"
                        }
                    }));
                }
            }
        });

        ws.on("close", (code, reason) => {
            console.log(`Websocket disconnected: ${code} ${reason.toString()}`);
        });

        ws.on("error", (error) => {
            console.error("Websocket connection error:", error.message);
        });

        ws.on("pong", () => {
            console.log("Websocket pong received.");
        });
    });

    wss.on("error", (error) => {
        console.error("WebSocket server error:", error);
    });

    return wss;
}