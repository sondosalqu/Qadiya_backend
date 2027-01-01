import type { Request, Response } from "express";
import * as comparisons from "../services/comparison-rules.service.js";
import { caseIdParamSchema } from "../validators/cases.validator.js";
import { clueBodySchema, clueParamsSchema, comparisonBodySchema, comparisonParamsSchema } from "../validators/comparison-rules.validator.js";

// admin only (adminCasesRouter: requireAuth + requireRole("admin"))

export async function getComparisons(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await comparisons.getComparisons(caseId));
}

export async function createComparison(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.status(201).json({ rule: await comparisons.createComparison(caseId, comparisonBodySchema.parse(req.body ?? {})) });
}

export async function updateComparison(req: Request, res: Response) {
  const { caseId, ruleId } = comparisonParamsSchema.parse(req.params);
  res.json({ rule: await comparisons.updateComparison(caseId, ruleId, comparisonBodySchema.parse(req.body ?? {}), req.get("If-Match")) });
}

export async function deleteComparison(req: Request, res: Response) {
  const { caseId, ruleId } = comparisonParamsSchema.parse(req.params);
  await comparisons.deleteComparison(caseId, ruleId, req.get("If-Match"));
  res.status(204).end();
}

export async function createClue(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.status(201).json({ clue: await comparisons.createClue(caseId, clueBodySchema.parse(req.body ?? {})) });
}

export async function deleteClue(req: Request, res: Response) {
  const { caseId, clueId } = clueParamsSchema.parse(req.params);
  await comparisons.deleteClue(caseId, clueId);
  res.status(204).end();
}
