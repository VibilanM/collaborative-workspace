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
