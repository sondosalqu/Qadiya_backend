import type { Request, Response } from "express";
import * as importService from "../services/case-import.service.js";
import { caseIdParamSchema, extractionBodySchema } from "../validators/admin-cases.validator.js";

export async function previewImport(req: Request, res: Response) {
  const result = await importService.previewCase(req.file!.buffer);   // uploadDocx تأكد إنه في ملف
  res.json(result);
}

export async function validateImport(req: Request, res: Response) {
  const { extraction } = extractionBodySchema.parse(req.body ?? {});
  res.json(await importService.problemsOf(extraction));
}

export async function commitImport(req: Request, res: Response) {
  const { extraction } = extractionBodySchema.parse(req.body ?? {});
  const result = await importService.commitCase(extraction, res.locals.user.id);
  res.status(201).json(result);
}

export async function publishCase(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await importService.publishCase(caseId));
}

export async function deleteCase(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  await importService.deleteDraft(caseId);
  res.status(204).end();
}
