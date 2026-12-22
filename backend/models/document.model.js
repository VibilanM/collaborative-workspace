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

const Document = mongoose.model("Document", documentSchema);

export default Document;