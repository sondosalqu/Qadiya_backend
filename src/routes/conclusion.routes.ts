import { Router } from "express";
import rateLimit from "express-rate-limit";
import * as conclusion from "../controllers/conclusion.controller.js";
import { requireAuth } from "../middleware/auth.js";

// each new line costs a call to the voice service (a line already spoken comes from the cache)
const voiceLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 40,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (_req, res) => String(res.locals.user?.id ?? "anon"),
  message: { error: { code: "TOO_MANY_REQUESTS", message: "Too many voice requests. Wait a minute." } },
});

/** /api/cases/:caseId/conclusion — FINAL RECKONING (services/finale) */
export const conclusionRouter = Router({ mergeParams: true });

conclusionRouter.get("/", requireAuth, conclusion.get);
conclusionRouter.put("/", requireAuth, conclusion.save);
conclusionRouter.get("/stage", requireAuth, conclusion.stage);
conclusionRouter.post("/confront", requireAuth, conclusion.confront);
conclusionRouter.post("/submit", requireAuth, conclusion.submit);
conclusionRouter.get("/result", requireAuth, conclusion.result);
conclusionRouter.post("/voice", requireAuth, voiceLimiter, conclusion.voice);
