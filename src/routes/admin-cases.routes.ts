import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { uploadDocx } from "../middleware/upload.js";
import * as adminCasesController from "../controllers/admin-cases.controller.js";

export const adminCasesRouter = Router();

// كل شي هون للأدمن بس
adminCasesRouter.use(requireAuth, requireRole("admin"));

adminCasesRouter.post("/import/preview", uploadDocx, adminCasesController.previewImport);
adminCasesRouter.post("/import/validate", adminCasesController.validateImport);
adminCasesRouter.post("/import/commit", adminCasesController.commitImport);

adminCasesRouter.post("/:caseId/publish", adminCasesController.publishCase);
adminCasesRouter.delete("/:caseId", adminCasesController.deleteCase);
