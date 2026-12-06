import type { Request, Response } from "express";
import { compareBodySchema, comparisonParamsSchema, labCaseParamsSchema } from "../validators/lab.validator.js";
import * as lab from "../services/lab.service.js";

export async function sources(req: Request, res: Response) {
  const { caseId } = labCaseParamsSchema.parse(req.params);
  res.status(200).json(await lab.listSources(res.locals.user.id, caseId));
}

export async function history(req: Request, res: Response) {
  const { caseId } = labCaseParamsSchema.parse(req.params);
  res.status(200).json(await lab.listComparisons(res.locals.user.id, caseId));
}

export async function compare(req: Request, res: Response) {
  const { caseId } = labCaseParamsSchema.parse(req.params);
  const body = compareBodySchema.parse(req.body ?? {});
  res.status(200).json(await lab.compare(res.locals.user.id, caseId, body));
}

export async function saveFinding(req: Request, res: Response) {
  const { caseId, comparisonId } = comparisonParamsSchema.parse(req.params);
  const result = await lab.saveComparisonAsFinding(res.locals.user.id, caseId, comparisonId);
  res.status(result && (result as { already_saved?: boolean }).already_saved ? 200 : 201).json(result);
}
