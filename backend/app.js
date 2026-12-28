import express from "express";
import cors from "cors";
import healthRoutes from "./routes/healthRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import documentRoutes from "./routes/documentRoutes.js";
import { requireAuth } from "./middleware/auth.middleware.js";
import errorHandler from "./middleware/error.middleware.js";
import canvasRoutes from "./routes/canvasRoutes.js";
import { metrics } from "./utils/metrics.js";

const app = express();

const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin: allowedOrigins
}));
app.use(express.json({ limit: "1mb" }));

app.use("/health", healthRoutes);
app.get("/metrics", (req, res) => {
    res.status(200).json(metrics.getSnapshot());
});

app.use("/auth", authRoutes);

app.use("/documents", requireAuth, documentRoutes);

app.use("/documents", requireAuth, canvasRoutes);

app.use((req, res) => {
    res.status(404).json({
        error: "Route not found"
    });
});

app.use(errorHandler);

export default app;