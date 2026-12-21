import { createClient } from "redis";

const subscriber = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

subscriber.on("error", (err) => {
    console.error("Redis subscriber error:", err.message);
});

await subscriber.connect();
console.log("Subscriber connected. Watiing for messages on 'test:channel'...");

await subscriber.subscribe("test:channel", (rawMessage, channel) => {
    const parsed = JSON.parse(rawMessage);
    console.log(`[${channel}] Received: ${parsed}`);
});