import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import * as controller from "../controllers/admin-analysis.controller.js";
import * as regions from "../controllers/admin-regions.controller.js";
import * as labRules from "../controllers/admin-lab-rules.controller.js";

export const adminAnalysisRouter = Router();


adminAnalysisRouter.use(requireAuth, requireRole("admin"));

adminAnalysisRouter.get("/evidence/:evidenceId/lines", controller.evidenceLines);
adminAnalysisRouter.post("/evidence/:evidenceId/frame", controller.evidenceFrame);

adminAnalysisRouter.get("/cases/:caseId/regions", regions.caseRegions);
adminAnalysisRouter.put("/scenes/:sceneId/regions", regions.saveSceneRegions);
adminAnalysisRouter.put("/evidence/:evidenceId/regions", regions.saveEvidenceRegions);

adminAnalysisRouter.get("/cases/:caseId/lab-rules", labRules.caseRules);
adminAnalysisRouter.post("/cases/:caseId/lab-rules", labRules.createRule);
adminAnalysisRouter.patch("/lab-rules/:ruleId", labRules.updateRule);
adminAnalysisRouter.delete("/lab-rules/:ruleId", labRules.deleteRule);
