import type { Request, Response } from "express";
import * as points from "../services/points.service.js";
import { caseParamsSchema } from "../validators/case-file.validator.js";

// res.locals.user is set by requireAuth; the progress is the token's player in the case of the URL

export async function getPoints(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await points.getPoints(res.locals.user.id, caseId));
}
