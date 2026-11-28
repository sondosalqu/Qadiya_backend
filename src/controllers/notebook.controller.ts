import type { Request, Response } from "express";
import * as notebook from "../services/notebook.service.js";
import {
  attachmentBody, attachmentParams, caseParams, createNoteBody, noteParams, pinBody, updateNoteBody,
} from "../validators/notebook.validator.js";

// res.locals.user is set by requireAuth; progress_id always comes from it and the case in the URL

export async function listNotes(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  res.json(await notebook.listNotes(res.locals.user.id, caseId));
}

export async function createNote(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  res.status(201).json(await notebook.createNote(res.locals.user.id, caseId, createNoteBody.parse(req.body)));
}

export async function updateNote(req: Request, res: Response) {
  const { caseId, noteId } = noteParams.parse(req.params);
  res.json(await notebook.updateNote(res.locals.user.id, caseId, noteId, updateNoteBody.parse(req.body)));
}

export async function setPinned(req: Request, res: Response) {
  const { caseId, noteId } = noteParams.parse(req.params);
  res.json(await notebook.setPinned(res.locals.user.id, caseId, noteId, pinBody.parse(req.body).pinned));
}

export async function deleteNote(req: Request, res: Response) {
  const { caseId, noteId } = noteParams.parse(req.params);
  await notebook.deleteNote(res.locals.user.id, caseId, noteId);
  res.status(204).end();
}

export async function addAttachment(req: Request, res: Response) {
  const { caseId, noteId } = noteParams.parse(req.params);
  const result = await notebook.addAttachment(res.locals.user.id, caseId, noteId, attachmentBody.parse(req.body));
  res.status(result.created ? 201 : 200).json({ note: result.note });
}

export async function removeAttachment(req: Request, res: Response) {
  const { caseId, noteId, attachmentId } = attachmentParams.parse(req.params);
  res.json(await notebook.removeAttachment(res.locals.user.id, caseId, noteId, attachmentId));
}
