import type { NextFunction, Request, Response } from "express";
import { isProtectedKey } from "../services/file-access.service.js";
import { fileSigningEnabled } from "../utils/signedFiles.js";


export async function blockProtectedFiles(req: Request, res: Response, next: NextFunction) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();

  if (fileSigningEnabled()) return next();
  try {
    if (await isProtectedKey(req.path)) {
      res.status(404).end();
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}
