import type { Request, Response } from "express";
import * as importService from "../services/case-import.service.js";
import * as draftService from "../services/admin-draft.service.js";
import * as mediaService from "../services/case-media.service.js";
import { caseIdParamSchema, caseListQuerySchema, commitBodySchema, extractionBodySchema, mediaSlotParamsSchema } from "../validators/admin-cases.validator.js";

// ---------- a saved case ----------
export async function listDrafts(req: Request, res: Response) {
  caseListQuerySchema.parse(req.query);
  res.json({ cases: await draftService.listDrafts() });
}

export async function getCaseFile(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await draftService.getCaseFile(caseId));
}

export async function getSolution(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await draftService.getSolution(caseId));
}

// ---------- import ----------
export async function previewImport(req: Request, res: Response) {
  const result = await importService.previewCase(req.file!.buffer, res.locals.user.id);   // uploadDocx تأكد إنه في ملف
  res.json(result);
}

export async function validateImport(req: Request, res: Response) {
  const { extraction, original } = extractionBodySchema.parse(req.body ?? {});
  res.json(await importService.validateCase(original, extraction, res.locals.user.id));
}

export async function commitImport(req: Request, res: Response) {
  const body = commitBodySchema.parse(req.body ?? {});
  const result = await importService.commitCase(body, res.locals.user.id);
  res.status(201).json(result);
}

export async function publishCase(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await importService.publishCase(caseId));
}

export async function publishCheck(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await importService.publishCheck(caseId));
}

export async function deleteCase(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  await importService.deleteDraft(caseId);
  res.status(204).end();
}

// ---------- media ----------
export async function listMedia(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json({ slots: (await mediaService.listSlots(caseId)).map(mediaService.forAdmin) });
}

export async function uploadMediaBulk(req: Request, res: Response) {
  const { caseId } = caseIdParamSchema.parse(req.params);
  res.json(await mediaService.uploadBulk(caseId, req.files as Express.Multer.File[]));   // uploadMediaFiles تأكد إنه في ملفات
}

export async function uploadMedia(req: Request, res: Response) {
  const { caseId, target, id } = mediaSlotParamsSchema.parse(req.params);
  res.json(mediaService.forAdmin(await mediaService.uploadOne(caseId, target, id, req.file!)));
}

export async function deleteMedia(req: Request, res: Response) {
  const { caseId, target, id } = mediaSlotParamsSchema.parse(req.params);
  await mediaService.removeOne(caseId, target, id);
  res.status(204).end();
}
