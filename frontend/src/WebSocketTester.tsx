import { useEffect, useRef, useState } from "react";

type ConnectionStatus =
    | "disconnected"
    | "connecting"
    | "connected";

type ChatMessage = {
    direction: "sent" | "received";
    content: string;
};

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:8001/ws";

export default function WebSocketTester() {
    const socketRef = useRef<WebSocket | null>(null);

    const [status, setStatus] =
        useState<ConnectionStatus>("disconnected");

    const [input, setInput] = useState("");

    const [messages, setMessages] = useState<ChatMessage[]>([]);

    function connect() {
        if (
            socketRef.current?.readyState === WebSocket.OPEN ||
            socketRef.current?.readyState === WebSocket.CONNECTING
        ) {
            return;
        }

        setStatus("connecting");

        const socket = new WebSocket(WS_URL);

        socketRef.current = socket;

        socket.onopen = () => {
            setStatus("connected");
        };

        socket.onmessage = (event) => {
            try {
                const message = JSON.parse(event.data);

                setMessages((previous) => [
                    ...previous,
                    {
                        direction: "received",
                        content: JSON.stringify(message, null, 2),
                    },
                ]);
            } catch {
                setMessages((previous) => [
                    ...previous,
                    {
                        direction: "received",
                        content: String(event.data),
                    },
                ]);
            }
        };

        socket.onerror = () => {
            setMessages((previous) => [
                ...previous,
                {
                    direction: "received",
                    content: "WebSocket connection error.",
                },
            ]);
        };

        socket.onclose = (event) => {
            setStatus("disconnected");

            setMessages((previous) => [
                ...previous,
                {
                    direction: "received",
                    content: `Disconnected: ${event.code} ${event.reason}`,
                },
            ]);

            if (socketRef.current === socket) {
                socketRef.current = null;
            }
        };
    }

    function disconnect() {
        socketRef.current?.close(1000, "Client disconnected");
    }

    function sendMessage() {
        const socket = socketRef.current;

        if (!socket || socket.readyState !== WebSocket.OPEN) {
            return;
        }

        const message = {
            type: "echo",
            payload: {
                text: input,
            },
        };

        socket.send(JSON.stringify(message));

        setMessages((previous) => [
            ...previous,
            {
                direction: "sent",
                content: JSON.stringify(message, null, 2),
            },
        ]);

        setInput("");
    }

    useEffect(() => {
        return () => {
            socketRef.current?.close(1000, "Component unmounted");
        };
    }, []);

    return (
        <main
            style={{
                padding: "30px",
                maxWidth: "800px",
                height: "100vh",
                overflowY: "auto",
                margin: "0 auto",
                color: "#f8fafc",
            }}
        >
            <h1>WebSocket Tester</h1>

            <p>
                Connection status: <strong>{status}</strong>
            </p>

            <div style={{ display: "flex", gap: "10px" }}>
                <button
                    onClick={connect}
                    disabled={status !== "disconnected"}
                    style={{ padding: "8px 14px", cursor: "pointer" }}
                >
                    Connect
                </button>

                <button
                    onClick={disconnect}
                    disabled={status !== "connected"}
                    style={{ padding: "8px 14px", cursor: "pointer" }}
                >
                    Disconnect
                </button>
            </div>

            <hr style={{ margin: "20px 0", borderColor: "#27272a" }} />

            <div style={{ display: "flex", gap: "10px" }}>
                <input
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    onKeyDown={(event) => {
                        if (
                            event.key === "Enter" &&
                            status === "connected" &&
                            input.trim()
                        ) {
                            sendMessage();
                        }
                    }}
                    placeholder="Enter a message"
                    style={{
                        flex: 1,
                        padding: "8px 12px",
                        borderRadius: "6px",
                        border: "1px solid #3f3f46",
                        background: "#18181b",
                        color: "#f8fafc",
                    }}
                />

                <button
                    onClick={sendMessage}
                    disabled={status !== "connected" || !input.trim()}
                    style={{ padding: "8px 14px", cursor: "pointer" }}
                >
                    Send
                </button>
            </div>

            <hr style={{ margin: "20px 0", borderColor: "#27272a" }} />

            <h2>Message history</h2>

            <div
                style={{
                    background: "#f3f4f6",
                    color: "#111827",
                    padding: "15px",
                    minHeight: "250px",
                    borderRadius: "8px",
                }}
            >
                {messages.map((message, index) => (
                    <pre
                        key={index}
                        style={{
                            padding: "10px",
                            background:
                                message.direction === "sent"
                                    ? "#dbeafe"
                                    : "#dcfce7",
                            color: "#111827",
                            borderRadius: "6px",
                            whiteSpace: "pre-wrap",
                        }}
                    >
                        <strong>{message.direction.toUpperCase()}</strong>
                        {"\n"}
                        {message.content}
                    </pre>
                ))}
            </div>
        </main>
    );
}
