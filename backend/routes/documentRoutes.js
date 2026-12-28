import { Router } from "express";

import {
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
} from "../controllers/documentControllers.js";

import {
    validateCreateDocument,
    validateRenameDocument
} from "../middleware/validate.middleware.js";

const router = Router();

router.post("/", validateCreateDocument, createDocument);

router.get("/", listDocuments);
router.get("/:id", getDocument);

router.patch("/:id", validateRenameDocument, renameDocument);

router.post("/:id/collaborators", addCollaborator);
router.post("/:id/collaborators/accept", acceptInvite);
router.post("/:id/collaborators/decline", declineInvite);
router.patch("/:id/collaborators/:targetUserId", updateCollaboratorRole);
router.delete("/:id/collaborators/:targetUserId", removeCollaborator);

router.delete("/:id", deleteDocument);

export default router;