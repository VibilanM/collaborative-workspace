import mongoose from "mongoose";

const canvasSchema = new mongoose.Schema(
    {
        version: {
            type: Number,
            default: 1
        },
        shapes: {
            type: [mongoose.Schema.Types.Mixed],
            default: []
        }
    },
    {
        _id: false
    }
);

const documentSchema = new mongoose.Schema(
    {
        title: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
            maxLength: 100
        },
        ownerId: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        collaborators: {
            type: [String],
            default: [],
            index: true
        },
        collaboratorRoles: {
            type: Map,
            of: {
                type: String,
                enum: ["editor", "viewer"]
            },
            default: {}
        },
        version: {
            type: Number,
            default: 0,
            min: 0
        },
        canvas: {
            type: canvasSchema,
            default: () => ({})
        }
    },
    {
        timestamps: true
    }
);

export function getDocumentRole(document, userId) {
    if (!document || !userId) return null;
    if (document.ownerId === userId) return "owner";
    if (!Array.isArray(document.collaborators) || !document.collaborators.includes(userId)) {
        return null;
    }

    const roles = document.collaboratorRoles;
    let role;
    if (roles instanceof Map) {
        role = roles.get(userId);
    } else if (roles && typeof roles === "object") {
        role = roles[userId];
    }

    return role === "viewer" ? "viewer" : "editor";
}

const Document = mongoose.model("Document", documentSchema);

export default Document;