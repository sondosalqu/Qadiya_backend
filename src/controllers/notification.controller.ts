import type { Request, Response } from "express";
import { requirePlayerProgress } from "../services/player-access.service.js";
import * as notifications from "../services/notification.service.js";
import { caseParams, markSeenBody } from "../validators/notification.validator.js";

// res.locals.user is set by requireAuth; the progress is the token's player in the case of the URL

export async function listNotifications(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  const scope = await requirePlayerProgress(res.locals.user.id, caseId);
  res.json(await notifications.listNotifications(scope));
}

export async function markSeen(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  const { ids } = markSeenBody.parse(req.body ?? {});
  const scope = await requirePlayerProgress(res.locals.user.id, caseId);
  res.json(await notifications.markSeen(scope, ids));
}
