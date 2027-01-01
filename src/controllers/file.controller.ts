import { activeAccount } from "../services/account.service.js";
import type { Request, Response } from "express";
import { fileParamsSchema, fileQuerySchema } from "../validators/file.validator.js";
import { verifyFileSignature } from "../services/file-access.service.js";
import { loadDeviceFileForPlayer } from "../services/finding.service.js";
import { localPathOf } from "../services/storage.service.js";
import { HttpError } from "../utils/HttpError.js";

// GET /api/files/:evidenceId?u=&e=&s=  ملف جوا حاوية، برابط موقّع
export async function getProtectedFile(req: Request, res: Response) {
  const { evidenceId } = fileParamsSchema.parse(req.params);
  const q = fileQuerySchema.safeParse(req.query);
  if (!q.success || !verifyFileSignature(evidenceId, q.data.u, q.data.e, q.data.v, q.data.s)) {
    throw new HttpError(403, "This file link is invalid or has expired", "FILE_LINK_INVALID");
  }
  if (!(await activeAccount(BigInt(q.data.u)))) throw new HttpError(403, "This file link is invalid or has expired", "FILE_LINK_INVALID");

  // الصلاحية من جديد: لو الجهاز انقفل أو الملف لسا مخفي، 404
  const { file } = await loadDeviceFileForPlayer(BigInt(q.data.u), BigInt(evidenceId));
  const stored = q.data.v === "thumb" ? file.thumbnail_url : file.file_url;
  if (!stored) throw new HttpError(404, "File not found", "FILE_NOT_FOUND");

  const full = localPathOf(stored);
  if (!full) return res.redirect(stored); // رابط خارجي

  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Cache-Control", "private, max-age=3600");
  // sendFile بيدعم Range، فالفيديو بيقدر يقفز لأي ثانية
  await new Promise<void>((resolve, reject) =>
    res.sendFile(full, (err) => {
      if (!err) return resolve();
      if (res.headersSent) return resolve();
      reject(new HttpError(404, "File not found", "FILE_MISSING"));
    }),
  );
}
