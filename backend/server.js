import "dotenv/config";

import { createServer } from "node:http";

import app from "./app.js";
import connectDB from "./config/database.js";
import { handleRemoteDocumentEvent, initializeWebSocket } from "./websocket/websocketServer.js";
import {
    connectRedis,
    disconnectRedis,
    subscribeToDocumentUpdates
} from "./config/redis.js";

const PORT = process.env.PORT || 8001;

async function startServer() {
    try {
        await connectDB();

        await connectRedis();

        const server = createServer(app);

        const wss = initializeWebSocket(server);

        await subscribeToDocumentUpdates(handleRemoteDocumentEvent);

        server.listen(PORT, () => {
            console.log(`HTTP server running on port ${PORT}`);
            console.log(`WebSocket endpoint: ws://localhost:${PORT}/ws`);
        });

        async function shutdown() {
            console.log("Shutting down server");

            for (const client of wss.clients) {
                client.close(1001, "Server shutting down");
            }

            wss.close(() => {
                server.close(async () => {
                    try {
                        const mongoose = await import("mongoose");
                        await mongoose.default.disconnect();
                        await disconnectRedis();
                        process.exit(0);
                    }
                    catch (error) {
                        console.error("Shutdown error:", error);
                        process.exit(1);
                    }
                });
            });
        }

        process.on("SIGTERM", shutdown);
        process.on("SIGINT", shutdown);
    }
    catch (error) {
        console.error("Failed to start server:", error.message);
        process.exit(1);
    }
}

startServer();