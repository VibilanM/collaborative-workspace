import { Router } from "express";
import { signup, login, me } from "../controllers/authControllers.js";
import { requireAuth } from "../middleware/auth.middleware.js"

const router = Router();

router.post("/signup", signup);
router.post("/login", login);
router.get("/me", requireAuth, me);

export default router;