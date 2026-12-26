import { verifyAuthToken } from "../utils/authToken.js";
import { metrics } from "../utils/metrics.js";

export function requireAuth(req, res, next) {
    const header = req.get("authorization") || "";
    const [scheme, token] = header.split(" ");

    if (scheme !== "Bearer" || !token) {
        metrics.authFailed();
        return res.status(401).json({
            error: "Authentication required"
        });
    }

    const payload = verifyAuthToken(token);
    if (!payload) {
        metrics.authFailed();
        return res.status(401).json({
            error: "Invalid or expired token"
        });
    }

    req.user = {
        id: payload.sub,
        username: payload.username
    };

    next();
}