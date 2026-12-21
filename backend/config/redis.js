import { createClient } from "redis";
import { randomUUID } from "node:crypto";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

let publisher = null;
let subscriber = null;

export async function connectRedis() {
    if (publisher?.isOpen) return publisher;

    const client = createClient({ url: REDIS_URL });

    client.on("error", (error) => {
        console.error("Redis publisher error:", error.message);
    });

    await client.connect();
    publisher = client;
    console.log("Redis publisher connected");

    const subClient = client.duplicate();

    subClient.on("error", (err) => {
        console.error("Redis subscriber error:", err.message);
    });

    await subClient.connect();
    subscriber = subClient;
    console.log("Redis subscriber connected");

    return publisher;
}

export async function publishDocumentUpdate(documentId, event) {
    if (!publisher?.isOpen) {
        return 0;
    }

    const channel = `document:${documentId}`;
    const payload = JSON.stringify({
        documentId,
        instanceId: SERVER_INSTANCE_ID,
        publishedAt: new Date().toISOString(),
        ...event
    });

    return publisher.publish(channel, payload);
}

export async function subscribeToDocumentUpdates(onEvent) {
    if (!subscriber?.isOpen) {
        throw new Error("Redis subscriber is not connected");
    }

    await subscriber.pSubscribe("document:*", (rawMessage, channel) => {
        try {
            const event = JSON.parse(rawMessage);
            onEvent(event, channel);
        }
        catch (error) {
            console.error("Invalid Redis event payload:", error.message);
        }
    });
}

export async function disconnectRedis() {
    if (subscriber?.isOpen) {
        await subscriber.quit();
        subscriber = null;
    }
    if (publisher?.isOpen) {
        await publisher.quit();
        publisher = null;
    }
    console.log("Redis connections closed");
}

export const SERVER_INSTANCE_ID = randomUUID();