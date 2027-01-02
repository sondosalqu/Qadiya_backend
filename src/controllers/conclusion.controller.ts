import type { Request, Response } from "express";
import * as conclusion from "../services/finale/conclusion.service.js";
import { caseParams, confrontBody, saveDraftBody, submitBody, voiceBody } from "../validators/conclusion.validator.js";

// res.locals.user is set by requireAuth; progress_id always comes from it and the case in the URL.
// no-store: a draft or a result must never come back from a cache for another player or before the submit
const send = (res: Response, body: unknown, status = 200) => void res.set("Cache-Control", "private, no-store").status(status).json(body);
const target = (req: Request, res: Response) => [res.locals.user.id as bigint, caseParams.parse(req.params).caseId] as const;

export async function get(req: Request, res: Response) {
  send(res, await conclusion.getConclusion(...target(req, res)));
}
export async function save(req: Request, res: Response) {
  send(res, await conclusion.saveDraft(...target(req, res), saveDraftBody.parse(req.body ?? {})));
}
export async function stage(req: Request, res: Response) {
  send(res, await conclusion.getStage(...target(req, res)));
}
export async function confront(req: Request, res: Response) {
  send(res, await conclusion.confrontAccused(...target(req, res), confrontBody.parse(req.body ?? {})));
}
export async function submit(req: Request, res: Response) {
  const to = target(req, res);
  submitBody.parse(req.body ?? {});
  const { result, created } = await conclusion.submitConclusion(...to);
  send(res, result, created ? 201 : 200);
}
export async function result(req: Request, res: Response) {
  send(res, await conclusion.getResult(...target(req, res)));
}
export async function voice(req: Request, res: Response) {
  const to = target(req, res);
  send(res, await conclusion.voiceOfLine(...to, voiceBody.parse(req.body ?? {}).line_id));
}
