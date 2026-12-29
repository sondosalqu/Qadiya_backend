import type { Request, Response } from "express";
import * as knowledge from "../services/knowledge.service.js";
import { caseIdParamSchema } from "../validators/cases.validator.js";
import { knowledgeBodySchema, personParamsSchema } from "../validators/knowledge.validator.js";

// admin only: adminCasesRouter / adminPersonsRouter use requireAuth + requireRole("admin")

export async function getKnowledge(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await knowledge.getKnowledge(caseId));
}

export async function saveKnowledge(req: Request, res: Response) {
  const { personId } = personParamsSchema.parse(req.params);
  res.json(await knowledge.saveKnowledge(personId, knowledgeBodySchema.parse(req.body ?? {}), req.get("If-Match")));
}
