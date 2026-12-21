import { createClient } from "redis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

let publisher = null;

export async function connectRedis() {
    if (publisher?.isOpen) return publisher;

    const client = createClient({ url: REDIS_URL });

    client.on("error", (error) => {
        console.error("Redis publisher error:", error.message);
    });

    await client.connect();
    publisher = client;
    console.log("Redis publisher connected");
    return publisher;
}

export async function publishDocumentUpdate(documentId, event) {
    if (!publisher?.isOpen) {
        return 0;
    }

    const channel = `document:${documentId}`;
    const payload = JSON.stringify({
        documentId,
        publishedAt: new Date().toISOString(),
        ...event
    });

    return publisher.publish(channel, payload);
}

export async function disconnectRedis() {
    if (!publisher?.isOpen) {
        await publisher.quit();
        publisher = null;
        console.log("Redis publisher disconnected");
    }
}