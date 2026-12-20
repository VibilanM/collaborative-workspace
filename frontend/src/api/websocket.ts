import { getCurrentUserId } from "./documents";

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:8001/ws";

export function createSocket(documentId: string, userId = getCurrentUserId()) {
    const socket = new WebSocket(
        `${WS_URL}?userId=${encodeURIComponent(userId)}`
    );

    socket.addEventListener("open", () => {
        socket.send(
            JSON.stringify({
                type: "room.join",
                payload: {
                    documentId,
                },
            })
        );
    });

    return socket;
}
