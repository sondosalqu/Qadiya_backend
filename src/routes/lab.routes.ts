import { Router } from "express";
import rateLimit from "express-rate-limit";
import * as lab from "../controllers/lab.controller.js";
import { requireAuth } from "../middleware/auth.js";

const compareLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (_req, res) => String(res.locals.user?.id ?? "anon"),
  message: { error: { code: "TOO_MANY_REQUESTS", message: "Too many comparisons. Wait a minute." } },
});

export const caseLabRouter = Router({ mergeParams: true });

caseLabRouter.get("/sources", requireAuth, lab.sources);
caseLabRouter.get("/comparisons", requireAuth, lab.history);
caseLabRouter.post("/compare", requireAuth, compareLimiter, lab.compare);
caseLabRouter.post("/comparisons/:comparisonId/finding", requireAuth, lab.saveFinding);
