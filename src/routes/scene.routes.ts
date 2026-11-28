import { Router } from "express";
import { listScenes, getScene, inspectScene, unlockDevice } from "../controllers/scene.controller.js";
import { requireAuth } from "../middleware/auth.js";

export const sceneRouter = Router();

sceneRouter.get("/", requireAuth, listScenes);
sceneRouter.get("/:sceneId", requireAuth, getScene);
sceneRouter.post("/:sceneId/inspect", requireAuth, inspectScene);
sceneRouter.post("/:sceneId/devices/:deviceId/unlock", requireAuth, unlockDevice);