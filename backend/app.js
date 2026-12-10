import express from "express";
import cors from "cors";
import healthRoutes from "./routes/healthRoutes.js";
import documentRoutes from "./routes/documentRoutes.js";
import { mockAuth } from "./middleware/mockAuth.middleware.js";
import errorHandler from "./middleware/error.middleware.js";
import canvasRoutes from "./routes/canvasRoutes.js";

const app = express();

app.use(cors({
    origin: "http://localhost:5173"
}));
app.use(express.json({ limit: "5mb" }));

app.use("/health", healthRoutes);

app.use("/documents", mockAuth, documentRoutes);

app.use("/documents", mockAuth, canvasRoutes);

app.use((req, res) => {
    res.status(404).json({
        error: "Route not found"
    });
});

app.use(errorHandler);

export default app;