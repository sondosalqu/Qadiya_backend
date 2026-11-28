import type { NextFunction, Request, Response } from "express";
import { isProtectedKey } from "../services/file-access.service.js";

// قبل /uploads و /media: ملف جوا حاوية ما بينفتح من هون، بس من /api/files الموقّع
export async function blockProtectedFiles(req: Request, res: Response, next: NextFunction) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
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
