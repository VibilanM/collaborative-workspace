import mongoose from "mongoose";
import Document from "../models/document.model.js";
import User from "../models/document.model.js";
import { publishDocumentUpdate } from "../config/redis.js";

function validId(id) {
    return mongoose.isValidObjectId(id);
}

function notFound(res) {
    return res.status(404).json({
        error: "Document not found"
    });
}

function accessFilter(userId) {
    return {
        $or: [
            { ownerId: userId },
            { collaborators: userId }
        ]
    };
}

async function createDocument(req, res) {
    const document = await Document.create({
        title: req.body.title,
        ownerId: req.user.id
    });

    return res.status(201).json(document);
}

async function listDocuments(req, res) {
    const documents = await Document.find(
        accessFilter(req.user.id)
    ).sort({ updatedAt: -1 });

    return res.status(200).json(documents);
}

async function getDocument(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const document = await Document.findOne({
        _id: req.params.id,
        ...accessFilter(req.user.id)
    });

    if (!document) {
        return notFound(res);
    }

    return res.status(200).json(document);
}

async function renameDocument(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id
        },
        {
            $set: {
                title: req.body.title.trim()
            }
        },
        {
            returnDocument: "after",
            runValidators: true
        }
    );

    if (!document) {
        return notFound(res);
    }

    try {
        await publishDocumentUpdate(document._id.toString(), {
            source: "rest",
            userId: req.user.id,
            type: "document.renamed",
            payload: {
                shapesCount: document.canvas?.shapes?.length ?? 0,
                updatedAt: document.updatedAt
            }
        });
    }
    catch (err) {
        console.error("Failed to publish document.renamed to Redis:", err.message);
    }

    return res.status(200).json(document);
}

async function deleteDocument(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const document = await Document.findOneAndDelete({
        _id: req.params.id,
        ownerId: req.user.id
    });

    if (!document) {
        return notFound(res);
    }

    return res.status(204).end();
}

async function addCollaborator(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const userId = req.body?.userId;
    if (typeof userId !== "string" || userId.trim().length === 0) {
        return res.status(400).json({
            error: "Valid userId is required"
        });
    }

    const rawTarget = req.body?.userId || req.body?.username;
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
        return res.status(400).json({
            error: "Valid userId or username is required"
        });
    }

    const target = rawTarget.trim();

    const targetUser = mongoose.isValidObjectId(target) ? await User.findById(target) : await User.findOne({ username: target.toLowerCase() });

    if (!targetUser) {
        return res.status(404).json({
            error: "Collaborator user not found"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id
        },
        {
            $addToSet: {
                collaborators: targetUser._id.toString()
            }
        },
        {
            returnDocument: "after"
        }
    );

    if (!document) {
        return notFound(res);
    }

    return res.status(200).json(document);
}

export {
    createDocument,
    listDocuments,
    getDocument,
    renameDocument,
    deleteDocument,
    addCollaborator
};