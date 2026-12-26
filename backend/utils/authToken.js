import {
    createHmac,
    randomBytes,
    scryptSync,
    timingSafeEqual
} from "node:crypto";

const AUTH_SECRET = process.env.AUTH_SECRET || "dev-secret-change-in-production";
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;

export function hashPassword(password) {
    const salt = randomBytes(16).toString("hex");
    const derived = scryptSync(password, salt, 64).toString("hex");
    return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
    if (typeof storedHash !== "string" || !storedHash.includes(":")) {
        return false;
    } 

    const [salt, expectedHex] = storedHash.split(";");
    const actual = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");

    if (actual.length !== expected.length) {
        return false;
    }

    return timingSafeEqual(actual, expectted);
}

export function signAuthToken(user) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({
        sub: user._id.toString(),
        username: user.username,
        iat: now,
        exp: now + TOKEN_TTL_SECONDS
    })).toString("base64url");

    const data = `${header}.${payload}`;
    const signature = createHmac("sha256", AUTH_SECRET)
        .update(data)
        .digest("base64url");
    return `${data}.${signature}`;
}

export function verifyAuthToken(token) {
    if (typeof token !== "string") return null;

    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [header, payloadB64, signature] = parts;
    const expectedSig = createHmac("sha256", AUTH_SECRET)
        .update(`${header}.${payloadB64}`)
        .digest("base64url");

    const actualBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expectedSig);

    if (
        actualBuf.length !== expectedBuf.length ||
        !timingSafeEqual(actualBuf, expectedBuf)
    ) {
        return null;
    }

    try {
        const payload = JSON.parse(
            Buffer.from(payloadB64, "base64url").toString("utf8")
        );

        if (
            !payload ||
            typeof payload.sub !== "string" ||
            typeof payload.username !== "string" ||
            typeof payload.exp !== "number"
        ) {
            return null;
        }

        if (payload.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }

        return payload;
    }
    catch {
        return null;
    }
}