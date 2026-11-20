import type { Request, Response } from "express";
import { frameBodySchema, videoParamsSchema } from "../validators/video.validator.js";
import * as frameService from "../services/frame.service.js";

export async function captureFrame(req: Request, res: Response) {
  const { evidenceId } = videoParamsSchema.parse(req.params);
  const { time } = frameBodySchema.parse(req.body ?? {});
  const result = await frameService.captureFrame(res.locals.user.id, evidenceId, time);
  res.status(200).json(result);
}
