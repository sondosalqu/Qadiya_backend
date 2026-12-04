import { Router } from "express";
import rateLimit from "express-rate-limit";
import * as interview from "../controllers/interview.controller.js";
import { requireAuth } from "../middleware/auth.js";

function perPlayer(limit: number, message: string) {
  return rateLimit({
    windowMs: 60 * 1000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (_req, res) => String(res.locals.user?.id ?? "anon"),
    message: { error: { code: "TOO_MANY_REQUESTS", message } },
  });
}
const askLimiter = perPlayer(20, "Too many questions. Wait a minute.");
const voiceLimiter = perPlayer(30, "Too many voice requests. Wait a minute.");

export const caseInterviewRouter = Router({ mergeParams: true });

caseInterviewRouter.get("/", requireAuth, interview.list);
caseInterviewRouter.get("/:personId", requireAuth, interview.get);
caseInterviewRouter.post("/:personId/start", requireAuth, interview.start);
caseInterviewRouter.post("/:personId/messages", requireAuth, askLimiter, interview.ask);
caseInterviewRouter.post("/:personId/confront", requireAuth, askLimiter, interview.confront);

export const interviewRouter = Router();

interviewRouter.get("/voices", requireAuth, interview.voices);
interviewRouter.post("/messages/:messageId/voice", requireAuth, voiceLimiter, interview.voice);
