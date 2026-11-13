import { Router } from "express";
import {
  forgotPassword, login, logout, me, register, resendCode, resetPassword, verifyEmail,
} from "../controllers/auth.controller.js";
import { requireAuth } from "../middleware/auth.js";
import { codeLimiter } from "../middleware/rateLimit.js";

export const authRouter = Router();
const limiter = codeLimiter();

authRouter.post("/register", limiter, register);
authRouter.post("/verify-email", limiter, verifyEmail);
authRouter.post("/resend-code", limiter, resendCode);
authRouter.post("/forgot-password", limiter, forgotPassword);
authRouter.post("/reset-password", limiter, resetPassword);
authRouter.post("/login", login);
authRouter.get("/me", requireAuth, me);
authRouter.post("/logout", requireAuth, logout);
