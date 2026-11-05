import type { Request, Response } from "express";
import * as casesService from "../services/cases.service.js";
import { caseIdParamSchema } from "../validators/cases.validator.js";


export async function listMyCases(_req: Request, res: Response) {
  const userId = res.locals.user.id;          // حطّه requireAuth
  const cases = await casesService.listMyCases(userId);
  res.json({ cases });
}


export async function openCase(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  const progress = await casesService.openCase(res.locals.user.id, caseId);
  res.json({ progress });
}