import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { HttpError } from "../utils/HttpError.js";

export const MAX_DOCX_BYTES = 15 * 1024 * 1024;

const DOCX_TYPES = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/octet-stream",                  // بعض المتصفحات بتبعت هيك
];

// ملف Word واحد بالذاكرة بس (ما بينحفظ على الديسك)
const docx = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.docx$/i.test(file.originalname) && DOCX_TYPES.includes(file.mimetype);
    if (ok) cb(null, true);
    else cb(new HttpError(400, "Only .docx files are accepted", "NOT_DOCX"));
  },
}).single("file");

export function uploadDocx(req: Request, res: Response, next: NextFunction) {
  docx(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") return next(new HttpError(413, "The file is larger than 15 MB", "FILE_TOO_LARGE"));
      return next(new HttpError(400, `Upload failed: ${err.message}`, "BAD_UPLOAD"));
    }
    if (err) return next(err);
    if (!req.file) return next(new HttpError(400, "Send the Word file in the field \"file\"", "NO_FILE"));
    next();
  });
}
