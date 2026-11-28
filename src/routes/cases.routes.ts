import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import * as casesController from "../controllers/cases.controller.js";
import * as caseFileController from "../controllers/case-file.controller.js";

export const casesRouter = Router();

casesRouter.get("/", requireAuth, casesController.listMyCases);

casesRouter.post("/:caseId/open", requireAuth, casesController.openCase);

// the case file a player reads (hidden items only after they are unlocked for this player)
casesRouter.get("/:caseId/file", requireAuth, caseFileController.getCaseFile);
casesRouter.get("/:caseId/people", requireAuth, caseFileController.listPeople);
casesRouter.get("/:caseId/people/:personId", requireAuth, caseFileController.getPerson);
casesRouter.get("/:caseId/statements", requireAuth, caseFileController.listStatements);
casesRouter.get("/:caseId/social", requireAuth, caseFileController.listSocialPosts);