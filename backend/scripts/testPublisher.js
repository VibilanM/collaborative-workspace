import { createClient } from "redis";

const publisher = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379"
});

publisher.on("error", (err) => {
    console.log("Redis publisher error:", err.message);
});

await publisher.connect();

const event = {
    type: "test.ping",
    text: "Hello across processes",
    sentAt: new Date().toISOString()
};

const receiverCount = await publisher.publish(
    "test:channel",
    JSON.stringify(event)
);

console.log(`Published test event. Active subscribers reached: ${receiverCount}`);
await publisher.quit();