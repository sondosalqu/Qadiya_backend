import type { Request, Response } from "express";
import {
  deviceParamsSchema,
  inspectBodySchema,
  listScenesQuerySchema,
  sceneParamsSchema,
  unlockBodySchema,
} from "../validators/scene.validator.js";
import * as sceneService from "../services/scene.service.js";

export async function listScenes(req: Request, res: Response) {
  const { caseId } = listScenesQuerySchema.parse(req.query);
  const result = await sceneService.listScenesForPlayer(res.locals.user.id, caseId);
  res.status(200).json(result);
}

export async function getScene(req: Request, res: Response) {
  const { sceneId } = sceneParamsSchema.parse(req.params);
  const result = await sceneService.getScene(res.locals.user.id, sceneId);
  res.status(200).json(result);
}



export async function inspectScene(req: Request, res: Response) {
  const { sceneId } = sceneParamsSchema.parse(req.params);
  const input = inspectBodySchema.parse(req.body ?? {});
  const result = await sceneService.inspectPoint(res.locals.user.id, sceneId, input);
  res.status(200).json(result);
}
export async function unlockDevice(req: Request, res: Response) {
  const { sceneId, deviceId } = deviceParamsSchema.parse(req.params);
  const { password } = unlockBodySchema.parse(req.body ?? {});
  const result = await sceneService.unlockDevice(res.locals.user.id, sceneId, deviceId, password);
  res.status(200).json(result);
}
