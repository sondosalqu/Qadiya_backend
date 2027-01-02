import type { Request, Response } from "express";
import * as timeline from "../services/timeline.service.js";
import {
  caseParams, conflictParams, createConflictBody, createEventBody, eventParams, updateEventBody,
} from "../validators/timeline.validator.js";

// res.locals.user is set by requireAuth; progress_id always comes from it and the case in the URL

export async function getTimeline(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  res.json(await timeline.getTimeline(res.locals.user.id, caseId));
}

export async function createEvent(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  res.status(201).json(await timeline.createEvent(res.locals.user.id, caseId, createEventBody.parse(req.body)));
}

export async function updateEvent(req: Request, res: Response) {
  const { caseId, eventId } = eventParams.parse(req.params);
  res.json(await timeline.updateEvent(res.locals.user.id, caseId, eventId, updateEventBody.parse(req.body)));
}

export async function deleteEvent(req: Request, res: Response) {
  const { caseId, eventId } = eventParams.parse(req.params);
  await timeline.deleteEvent(res.locals.user.id, caseId, eventId);
  res.status(204).end();
}

export async function createConflict(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  const r = await timeline.createConflict(res.locals.user.id, caseId, createConflictBody.parse(req.body));
  res.status(r.created ? 201 : 200).json({ conflict: r.conflict });
}

export async function deleteConflict(req: Request, res: Response) {
  const { caseId, conflictId } = conflictParams.parse(req.params);
  await timeline.deleteConflict(res.locals.user.id, caseId, conflictId);
  res.status(204).end();
}
