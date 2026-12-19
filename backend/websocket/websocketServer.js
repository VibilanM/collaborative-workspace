import { WebSocketServer, WebSocket } from "ws";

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