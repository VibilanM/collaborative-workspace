import { Router } from "express";

import { saveCanvas } from "../controllers/canvasControllers.js";
import { validateCanvas } from "../middleware/canvasValidation.middleware.js";

const router = Router();

router.patch("/:id/canvas", validateCanvas, saveCanvas);

export default router;