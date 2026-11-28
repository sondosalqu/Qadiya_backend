import type { Request, Response } from "express";
import * as caseFile from "../services/case-file.service.js";
import * as evidence from "../services/evidence.service.js";
import { caseParamsSchema, personParamsSchema } from "../validators/case-file.validator.js";

// res.locals.user is set by requireAuth

export async function getCaseFile(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await caseFile.getCaseFile(res.locals.user.id, caseId));
}

export async function listPeople(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await caseFile.listPeople(res.locals.user.id, caseId));
}

export async function getPerson(req: Request, res: Response) {
  const { caseId, personId } = personParamsSchema.parse(req.params);
  res.json(await caseFile.getPerson(res.locals.user.id, caseId, personId));
}

export async function listStatements(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await caseFile.listStatements(res.locals.user.id, caseId));
}

export async function listSocialPosts(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await caseFile.listSocialPosts(res.locals.user.id, caseId));
}

export async function listEvidence(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await evidence.listEvidence(res.locals.user.id, caseId));
}
