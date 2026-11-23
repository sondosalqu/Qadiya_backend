import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import * as controller from "../controllers/admin-analysis.controller.js";

export const adminAnalysisRouter = Router();


adminAnalysisRouter.use(requireAuth, requireRole("admin"));

adminAnalysisRouter.get("/evidence/:evidenceId/lines", controller.evidenceLines);
adminAnalysisRouter.post("/evidence/:evidenceId/frame", controller.evidenceFrame);
