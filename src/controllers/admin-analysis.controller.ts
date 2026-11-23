import type { Request, Response } from "express";
import {
  evidenceParamsSchema,
  frameBodySchema,
} from "../validators/admin-analysis.validator.js";
import * as analysis from "../services/admin-analysis.service.js";


export async function evidenceLines(req: Request, res: Response) {
  const { evidenceId } = evidenceParamsSchema.parse(req.params);
  res.json(await analysis.evidenceLines(evidenceId));
}

export async function evidenceFrame(req: Request, res: Response) {
  const { evidenceId } = evidenceParamsSchema.parse(req.params);
  const { time } = frameBodySchema.parse(req.body ?? {});
  res.json(await analysis.evidenceFrame(evidenceId, time));
}
