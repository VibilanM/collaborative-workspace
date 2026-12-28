import mongoose from "mongoose";
import Document, { getCollaboratorStatus, getDocumentRole } from "../models/document.model.js";
import User from "../models/user.model.js";
import { publishDocumentUpdate } from "../config/redis.js";
import {
    syncRoomCollaborator,
    syncRoomCollaboratorAccepted,
    syncRoomTitle
} from "../websocket/websocketServer.js";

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

async function enrichDocuments(docs, currentUserId) {
    const plainDocs = docs.map((d) =>
        typeof d.toObject === "function" ? d.toObject({ flattenMaps: true }) : d
    );

    const userIds = new Set();
    for (const d of plainDocs) {
        if (d.ownerId && mongoose.isValidObjectId(d.ownerId)) {
            userIds.add(d.ownerId);
        }
        for (const cId of d.collaborators || []) {
            if (mongoose.isValidObjectId(cId)) {
                userIds.add(cId);
            }
        }
    }

    const users = userIds.size > 0
        ? await User.find({ _id: { $in: [...userIds] } }).select("_id username").lean()
        : [];
    const usernameById = new Map(users.map((u) => [u._id.toString(), u.username]));

    return plainDocs.map((d) => {
        const myRole = getDocumentRole(d, currentUserId);
        const myInviteStatus = getCollaboratorStatus(d, currentUserId);
        const collaboratorDetails = (d.collaborators || []).map((cId) => {
            const role = d.collaboratorRoles?.[cId] === "viewer" ? "viewer" : "editor";
            const status = d.collaboratorStatus?.[cId] === "invited" ? "invited" : "accepted";
            return {
                userId: cId,
                username: usernameById.get(cId) || cId,
                role,
                status
            };
        });

        return {
            ...d,
            myRole,
            myInviteStatus,
            ownerUsername: usernameById.get(d.ownerId) || d.ownerId,
            collaboratorDetails,
            shapesCount: Array.isArray(d.canvas?.shapes) ? d.canvas.shapes.length : 0
        };
    });
}

async function enrichDocument(doc, currentUserId) {
    const [enriched] = await enrichDocuments([doc], currentUserId);
    return enriched;
}

async function createDocument(req, res) {
    const document = await Document.create({
        title: req.body.title,
        ownerId: req.user.id
    });

    return res.status(201).json(await enrichDocument(document, req.user.id));
}

async function listDocuments(req, res) {
    const documents = await Document.find(
        accessFilter(req.user.id)
    ).sort({ updatedAt: -1 });

    return res.status(200).json(await enrichDocuments(documents, req.user.id));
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

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function renameDocument(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: req.params.id,
        ...accessFilter(req.user.id)
    });

    if (!existing) {
        return notFound(res);
    }

    if (existing.ownerId !== req.user.id) {
        return res.status(403).json({
            error: "Only the document owner can rename this document"
        });
    }

    const nextTitle = req.body.title.trim();
    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id
        },
        {
            $set: {
                title: nextTitle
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

    const docId = document._id.toString();
    syncRoomTitle(docId, document.title);

    try {
        await publishDocumentUpdate(docId, {
            source: "rest",
            userId: req.user.id,
            type: "document.renamed",
            payload: {
                title: document.title,
                shapesCount: document.canvas?.shapes?.length ?? 0,
                updatedAt: document.updatedAt
            }
        });
    }
    catch (err) {
        console.error("Failed to publish document.renamed to Redis:", err.message);
    }

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function deleteDocument(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: req.params.id,
        ...accessFilter(req.user.id)
    });

    if (!existing) {
        return notFound(res);
    }

    if (existing.ownerId !== req.user.id) {
        return res.status(403).json({
            error: "Only the document owner can delete this document"
        });
    }

    await Document.deleteOne({
        _id: req.params.id,
        ownerId: req.user.id
    });

    return res.status(204).end();
}

async function addCollaborator(req, res) {
    if (!validId(req.params.id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: req.params.id,
        ...accessFilter(req.user.id)
    });

    if (!existing) {
        return notFound(res);
    }

    if (existing.ownerId !== req.user.id) {
        return res.status(403).json({
            error: "Only the document owner can manage collaborators"
        });
    }

    const rawTarget = req.body?.userId || req.body?.username;
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
        return res.status(400).json({
            error: "Valid userId or username is required"
        });
    }

    const role = req.body?.role ?? "editor";
    if (role !== "editor" && role !== "viewer") {
        return res.status(400).json({
            error: "Role must be 'editor' or 'viewer'"
        });
    }

    const target = rawTarget.trim();
    const targetUser = mongoose.isValidObjectId(target)
        ? await User.findById(target)
        : await User.findOne({ username: target.toLowerCase() });

    if (!targetUser) {
        return res.status(404).json({
            error: "Collaborator user not found"
        });
    }

    const targetId = targetUser._id.toString();
    if (targetId === req.user.id) {
        return res.status(400).json({
            error: "You are already the document owner"
        });
    }

    const alreadyCollaborator = existing.collaborators.includes(targetId);
    const currentStatus = alreadyCollaborator
        ? getCollaboratorStatus(existing, targetId)
        : "invited";
    const nextStatus = alreadyCollaborator ? currentStatus : "invited";

    const document = await Document.findOneAndUpdate(
        {
            _id: req.params.id,
            ownerId: req.user.id
        },
        {
            $addToSet: {
                collaborators: targetId
            },
            $set: {
                [`collaboratorRoles.${targetId}`]: role,
                [`collaboratorStatus.${targetId}`]: nextStatus
            }
        },
        {
            returnDocument: "after"
        }
    );

    if (!document) {
        return notFound(res);
    }

    const docId = document._id.toString();
    syncRoomCollaborator(docId, targetId, role, nextStatus);

    try {
        await publishDocumentUpdate(docId, {
            source: "rest",
            type: "collaborator.updated",
            payload: {
                userId: targetId,
                role,
                status: nextStatus
            }
        });
    }
    catch (err) {
        console.error("Failed to publish collaborator.updated to Redis:", err.message);
    }

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function updateCollaboratorRole(req, res) {
    const { id, targetUserId } = req.params;
    if (!validId(id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const role = req.body?.role;
    if (role !== "editor" && role !== "viewer") {
        return res.status(400).json({
            error: "Role must be 'editor' or 'viewer'"
        });
    }

    const existing = await Document.findOne({
        _id: id,
        ...accessFilter(req.user.id)
    });

    if (!existing) {
        return notFound(res);
    }

    if (existing.ownerId !== req.user.id) {
        return res.status(403).json({
            error: "Only the document owner can manage collaborators"
        });
    }

    if (!existing.collaborators.includes(targetUserId)) {
        return res.status(404).json({
            error: "Collaborator not found on this document"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: id,
            ownerId: req.user.id
        },
        {
            $set: {
                [`collaboratorRoles.${targetUserId}`]: role
            }
        },
        {
            returnDocument: "after"
        }
    );

    const docId = document._id.toString();
    syncRoomCollaborator(docId, targetUserId, role);

    try {
        await publishDocumentUpdate(docId, {
            source: "rest",
            type: "collaborator.updated",
            payload: {
                userId: targetUserId,
                role
            }
        });
    }
    catch (err) {
        console.error("Failed to publish collaborator.updated to Redis:", err.message);
    }

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function removeCollaborator(req, res) {
    const { id, targetUserId } = req.params;
    if (!validId(id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: id,
        ...accessFilter(req.user.id)
    });

    if (!existing) {
        return notFound(res);
    }

    if (existing.ownerId !== req.user.id) {
        return res.status(403).json({
            error: "Only the document owner can manage collaborators"
        });
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: id,
            ownerId: req.user.id
        },
        {
            $pull: {
                collaborators: targetUserId
            },
            $unset: {
                [`collaboratorRoles.${targetUserId}`]: "",
                [`collaboratorStatus.${targetUserId}`]: ""
            }
        },
        {
            returnDocument: "after"
        }
    );

    const docId = document._id.toString();
    syncRoomCollaborator(docId, targetUserId, null);

    try {
        await publishDocumentUpdate(docId, {
            source: "rest",
            type: "collaborator.removed",
            payload: {
                userId: targetUserId
            }
        });
    }
    catch (err) {
        console.error("Failed to publish collaborator.removed to Redis:", err.message);
    }

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function acceptInvite(req, res) {
    const { id } = req.params;
    if (!validId(id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: id,
        collaborators: req.user.id
    });

    if (!existing) {
        return notFound(res);
    }

    const document = await Document.findOneAndUpdate(
        {
            _id: id,
            collaborators: req.user.id
        },
        {
            $set: {
                [`collaboratorStatus.${req.user.id}`]: "accepted"
            }
        },
        {
            returnDocument: "after"
        }
    );

    const docId = document._id.toString();
    syncRoomCollaboratorAccepted(docId, req.user.id);

    try {
        await publishDocumentUpdate(docId, {
            source: "rest",
            type: "collaborator.accepted",
            payload: {
                userId: req.user.id
            }
        });
    }
    catch (err) {
        console.error("Failed to publish collaborator.accepted to Redis:", err.message);
    }

    return res.status(200).json(await enrichDocument(document, req.user.id));
}

async function declineInvite(req, res) {
    const { id } = req.params;
    if (!validId(id)) {
        return res.status(400).json({
            error: "Invalid document ID"
        });
    }

    const existing = await Document.findOne({
        _id: id,
        collaborators: req.user.id
    });

    if (!existing) {
        return notFound(res);
    }

    await Document.updateOne(
        {
            _id: id,
            collaborators: req.user.id
        },
        {
            $pull: {
                collaborators: req.user.id
            },
            $unset: {
                [`collaboratorRoles.${req.user.id}`]: "",
                [`collaboratorStatus.${req.user.id}`]: ""
            }
        }
    );

    syncRoomCollaborator(id, req.user.id, null);

    try {
        await publishDocumentUpdate(id, {
            source: "rest",
            type: "collaborator.removed",
            payload: {
                userId: req.user.id
            }
        });
    }
    catch (err) {
        console.error("Failed to publish collaborator.removed to Redis:", err.message);
    }

    return res.status(204).end();
}

export {
    createDocument,
    listDocuments,
    getDocument,
    renameDocument,
    deleteDocument,
    addCollaborator,
    updateCollaboratorRole,
    removeCollaborator,
    acceptInvite,
    declineInvite
};
