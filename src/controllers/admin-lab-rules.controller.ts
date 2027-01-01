import type { Request, Response } from "express";
import {
  caseParamsSchema,
  createRuleSchema,
  ruleParamsSchema,
  updateRuleSchema,
} from "../validators/admin-lab-rules.validator.js";
import * as rules from "../services/admin-lab-rules.service.js";

export async function caseRules(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await rules.caseRules(caseId));
}

export async function createRule(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  const body = createRuleSchema.parse(req.body ?? {});
  res.status(201).json(await rules.createRule(caseId, body));
}

export async function updateRule(req: Request, res: Response) {
  const { ruleId } = ruleParamsSchema.parse(req.params);
  const body = updateRuleSchema.parse(req.body ?? {});
  res.json(await rules.updateRule(ruleId, body));
}

export async function deleteRule(req: Request, res: Response) {
  const { ruleId } = ruleParamsSchema.parse(req.params);
  res.json(await rules.deleteRule(ruleId));
}
