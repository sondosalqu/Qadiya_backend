import { Router } from "express";
import { captureFrame } from "../controllers/video.controller.js";
import { requireAuth } from "../middleware/auth.js";

export const videoRouter = Router();

// POST /api/videos/:evidenceId/frame   body: { "time": 7.4 }
videoRouter.post("/:evidenceId/frame", requireAuth, captureFrame);
