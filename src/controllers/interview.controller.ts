import type { Request, Response } from "express";
import {
  askBodySchema,
  caseParamsSchema,
  confrontBodySchema,
  personParamsSchema,
  voiceParamsSchema,
} from "../validators/interview.validator.js";
import * as interrogation from "../services/interrogation.service.js";
import * as voiceService from "../services/interview-voice.service.js";

export async function list(req: Request, res: Response) {
  const { caseId } = caseParamsSchema.parse(req.params);
  res.status(200).json(await interrogation.listInterviews(res.locals.user.id, caseId));
}

export async function get(req: Request, res: Response) {
  const { caseId, personId } = personParamsSchema.parse(req.params);
  res.status(200).json(await interrogation.getInterview(res.locals.user.id, caseId, personId));
}

export async function start(req: Request, res: Response) {
  const { caseId, personId } = personParamsSchema.parse(req.params);
  res.status(200).json(await interrogation.startInterview(res.locals.user.id, caseId, personId));
}

export async function ask(req: Request, res: Response) {
  const { caseId, personId } = personParamsSchema.parse(req.params);
  const { text } = askBodySchema.parse(req.body ?? {});
  res.status(200).json(await interrogation.ask(res.locals.user.id, caseId, personId, text));
}

export async function confront(req: Request, res: Response) {
  const { caseId, personId } = personParamsSchema.parse(req.params);
  const { finding_id, text } = confrontBodySchema.parse(req.body ?? {});
  res.status(200).json(await interrogation.confront(res.locals.user.id, caseId, personId, finding_id, text));
}

export async function voice(req: Request, res: Response) {
  const { messageId } = voiceParamsSchema.parse(req.params);
  const msg = await interrogation.personMessageForVoice(res.locals.user.id, messageId);
  const { voice: voiceName } = await voiceService.voiceForPerson(msg.personId);
  res.status(200).json(await voiceService.speak({ text: msg.text, voice: voiceName, mood: msg.mood }));
}

export function voices(_req: Request, res: Response) {
  res.status(200).json({ voices: voiceService.GEMINI_VOICES });
}
