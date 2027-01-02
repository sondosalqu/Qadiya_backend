import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import * as knowledge from "../controllers/knowledge.controller.js";

// /api/admin/persons — admin only
export const adminPersonsRouter = Router();
adminPersonsRouter.use(requireAuth, requireRole("admin"));

// Character Knowledge of one person (a draft only: withDraftCase)
adminPersonsRouter.put("/:personId/knowledge", knowledge.saveKnowledge);
