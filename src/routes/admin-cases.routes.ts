import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { uploadDocx, uploadMediaFile, uploadMediaFiles } from "../middleware/upload.js";
import * as adminCasesController from "../controllers/admin-cases.controller.js";
import * as gameRules from "../controllers/game-rules.controller.js";
import * as comparisons from "../controllers/comparison-rules.controller.js";
import * as knowledge from "../controllers/knowledge.controller.js";

export const adminCasesRouter = Router();

// كل شي هون للأدمن بس
adminCasesRouter.use(requireAuth, requireRole("admin"));
// drafts and Part C: never kept by the browser or anything on the way
adminCasesRouter.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

// going back to a saved case (read only)
adminCasesRouter.get("/", adminCasesController.listDrafts);
adminCasesRouter.get("/:caseId/case-file", adminCasesController.getCaseFile);
adminCasesRouter.get("/:caseId/solution", adminCasesController.getSolution);            // Part C, on its own

adminCasesRouter.post("/import/preview", uploadDocx, adminCasesController.previewImport);
adminCasesRouter.post("/import/validate", adminCasesController.validateImport);
adminCasesRouter.post("/import/commit", adminCasesController.commitImport);

// صور وفيديوهات القضية (بعد Save as draft وقبل Publish)
adminCasesRouter.get("/:caseId/media", adminCasesController.listMedia);
adminCasesRouter.post("/:caseId/media/bulk", uploadMediaFiles, adminCasesController.uploadMediaBulk);
adminCasesRouter.put("/:caseId/media/:target/:id", uploadMediaFile, adminCasesController.uploadMedia);
adminCasesRouter.delete("/:caseId/media/:target/:id", adminCasesController.deleteMedia);

// Game Rules: Investigation Points and unlock rules (changes on a draft only: withDraftCase)
adminCasesRouter.get("/:caseId/game-rules", gameRules.getGameRules);
adminCasesRouter.put("/:caseId/points", gameRules.updatePoints);
adminCasesRouter.post("/:caseId/unlock-rules", gameRules.createRule);
adminCasesRouter.put("/:caseId/unlock-rules/:ruleId", gameRules.updateRule);
adminCasesRouter.delete("/:caseId/unlock-rules/:ruleId", gameRules.deleteRule);

// Lab comparisons: two regions and the clue their comparison gives; clues the admin adds for them
adminCasesRouter.get("/:caseId/comparison-rules", comparisons.getComparisons);
adminCasesRouter.post("/:caseId/comparison-rules", comparisons.createComparison);
adminCasesRouter.put("/:caseId/comparison-rules/:ruleId", comparisons.updateComparison);
adminCasesRouter.delete("/:caseId/comparison-rules/:ruleId", comparisons.deleteComparison);
adminCasesRouter.post("/:caseId/clues", comparisons.createClue);
adminCasesRouter.delete("/:caseId/clues/:clueId", comparisons.deleteClue);

// Character Knowledge of the case (read); PUT is per person: /api/admin/persons/:personId/knowledge
adminCasesRouter.get("/:caseId/knowledge", knowledge.getKnowledge);

adminCasesRouter.get("/:caseId/publish-check", adminCasesController.publishCheck);   // read only: what blocks the publish
adminCasesRouter.post("/:caseId/publish", adminCasesController.publishCase);
adminCasesRouter.delete("/:caseId", adminCasesController.deleteCase);
