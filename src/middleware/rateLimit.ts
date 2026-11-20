import rateLimit from "express-rate-limit";
import { env } from "../config/env.js";

// حد للطلبات اللي بتبعت إيميلات أو بتجرب أكواد، لكل IP
export function codeLimiter(limit = 30, skip = env.NODE_ENV === "test") {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => skip,
    message: { error: { code: "TOO_MANY_REQUESTS", message: "Too many attempts. Please try again in a few minutes." } },
  });
}
