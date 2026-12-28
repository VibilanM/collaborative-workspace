import mongoose from "mongoose";
import Document, { getDocumentRole } from "../models/document.model.js";
import { publishDocumentUpdate } from "../config/redis.js";

export async function saveCanvas(req, res) {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: id,
        $or: [
            { ownerId: req.user.id },
            { collaborators: req.user.id }
        ]
    });

    if (!existing) {
        return res.status(404).json({
            error: "Document not found"
        });
    }

    if (getDocumentRole(existing, req.user.id) === "viewer") {
        return res.status(403).json({
            error: "Viewers cannot modify this document"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: id,
            $or: [
                { ownerId: req.user.id },
                { collaborators: req.user.id }
            ]
        },
        {
            $set: {
                canvas: req.body
            },
            $inc: {
                version: 1
            }
        },
        {
            returnDocument: "after",
            runValidators: true
        }
    ).select("_id title version canvas updatedAt");

    if (!document) {
        return res.status(404).json({
            error: "Document not found"
        });
    }

    try {
        await publishDocumentUpdate(document._id.toString(), {
            source: "rest",
            userId: req.user.id,
            type: "canvas.saved",
            version: document.version,
            payload: {
                shapesCount: document.canvas?.shapes?.length ?? 0,
                updatedAt: document.updatedAt
            }
        });
    }
    catch (err) {
        console.error("Failed to publish canvas.saved to Redis:", err.message);
    }

    return res.status(200).json({
        message: "Canvas saved",
        document: document
    });
}