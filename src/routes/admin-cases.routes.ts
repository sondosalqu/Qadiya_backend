import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { uploadDocx, uploadMediaFile, uploadMediaFiles } from "../middleware/upload.js";
import * as adminCasesController from "../controllers/admin-cases.controller.js";

export const adminCasesRouter = Router();

// كل شي هون للأدمن بس
adminCasesRouter.use(requireAuth, requireRole("admin"));

adminCasesRouter.post("/import/preview", uploadDocx, adminCasesController.previewImport);
adminCasesRouter.post("/import/validate", adminCasesController.validateImport);
adminCasesRouter.post("/import/commit", adminCasesController.commitImport);

// صور وفيديوهات القضية (بعد Save as draft وقبل Publish)
adminCasesRouter.get("/:caseId/media", adminCasesController.listMedia);
adminCasesRouter.post("/:caseId/media/bulk", uploadMediaFiles, adminCasesController.uploadMediaBulk);
adminCasesRouter.put("/:caseId/media/:target/:id", uploadMediaFile, adminCasesController.uploadMedia);
adminCasesRouter.delete("/:caseId/media/:target/:id", adminCasesController.deleteMedia);

adminCasesRouter.post("/:caseId/publish", adminCasesController.publishCase);
adminCasesRouter.delete("/:caseId", adminCasesController.deleteCase);
