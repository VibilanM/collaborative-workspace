import { createClient } from "redis";

const subscriber = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

subscriber.on("error", (err) => {
    console.error("Observer Redis error:", err.message);
});

await subscriber.connect();
console.log("Document observer listening on pattern 'document:*'...");

await subscriber.pSubscribe("document:*", (rawMesssage, channel) => {
    const event = JSON.parse(rawMessage);
    console.log(`\n[${event.publishedAt}] ${channel} | source=${event.source} | type=${event.type}`);
    console.log(JSON.stringify(event.payload, null, 2));
});

process.on("SIGINT", async () => {
    await subscriber.quit();
    process.exit(0);
});