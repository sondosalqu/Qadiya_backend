import { Router } from "express";
import { getProtectedFile } from "../controllers/file.controller.js";

export const fileRouter = Router();

// بدون requireAuth: التوقيع بالرابط هو الإثبات (<img> و <video> ما بيبعتوا token)
fileRouter.get("/:evidenceId", getProtectedFile);
