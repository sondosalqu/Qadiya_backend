import type { Request, Response } from "express";
import {
  caseParamsSchema,
  evidenceParamsSchema,
  postParamsSchema,
  saveRegionsSchema,
  sceneParamsSchema,
} from "../validators/admin-regions.validator.js";
import * as regions from "../services/admin-regions.service.js";

export async function caseRegions(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.json(await regions.caseRegions(caseId));
}

export async function saveSceneRegions(req: Request, res: Response) {
  const { sceneId } = sceneParamsSchema.parse(req.params);
  const body = saveRegionsSchema.parse(req.body ?? {});
  res.json(await regions.saveRegions({ kind: "scene", id: sceneId }, body.regions, req.get("If-Match")));
}

export async function saveEvidenceRegions(req: Request, res: Response) {
  const { evidenceId } = evidenceParamsSchema.parse(req.params);
  const body = saveRegionsSchema.parse(req.body ?? {});
  res.json(await regions.saveRegions({ kind: "evidence", id: evidenceId }, body.regions, req.get("If-Match")));
}

export async function savePostRegions(req: Request, res: Response) {
  const { postId } = postParamsSchema.parse(req.params);
  const body = saveRegionsSchema.parse(req.body ?? {});
  res.json(await regions.saveRegions({ kind: "post", id: postId }, body.regions, req.get("If-Match")));
}
