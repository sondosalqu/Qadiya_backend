import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import * as casesController from "../controllers/cases.controller.js";

export const casesRouter = Router();

casesRouter.get("/", requireAuth, casesController.listMyCases);

casesRouter.post("/:caseId/open", requireAuth, casesController.openCase);