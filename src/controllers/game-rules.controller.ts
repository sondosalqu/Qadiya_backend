import type { Request, Response } from "express";
import * as rules from "../services/game-rules.service.js";
import { caseIdParamSchema } from "../validators/cases.validator.js";
import { pointsBodySchema, ruleBodySchema, ruleParamsSchema } from "../validators/game-rules.validator.js";

// admin only (adminCasesRouter: requireAuth + requireRole("admin"))

export async function getGameRules(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await rules.getGameRules(caseId));
}

export async function updatePoints(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await rules.updatePoints(caseId, pointsBodySchema.parse(req.body ?? {}), req.get("If-Match")));
}

export async function createRule(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.status(201).json({ rule: await rules.createRule(caseId, ruleBodySchema.parse(req.body ?? {})) });
}

export async function updateRule(req: Request, res: Response) {
  const { caseId, ruleId } = ruleParamsSchema.parse(req.params);
  res.json({ rule: await rules.updateRule(caseId, ruleId, ruleBodySchema.parse(req.body ?? {}), req.get("If-Match")) });
}

export async function deleteRule(req: Request, res: Response) {
  const { caseId, ruleId } = ruleParamsSchema.parse(req.params);
  await rules.deleteRule(caseId, ruleId, req.get("If-Match"));
  res.status(204).end();
}
