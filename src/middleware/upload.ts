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

// صور وفيديوهات القضية: النوع والمحتوى بينفحصوا لكل ملف بالـservice (utils/media.ts)
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;     // الفيديو. الصورة حدها 15MB بالفحص
export const MAX_BULK_FILES = 60;
const media = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MEDIA_BYTES, files: MAX_BULK_FILES } });

function mediaErrors(next: NextFunction) {
  return (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") return next(new HttpError(413, "A file is larger than 50 MB", "FILE_TOO_LARGE"));
      // more files than allowed: multer says LIMIT_FILE_COUNT or, past array()'s maxCount, LIMIT_UNEXPECTED_FILE on "files"
      if (err.code === "LIMIT_FILE_COUNT" || (err.code === "LIMIT_UNEXPECTED_FILE" && err.field === "files"))
        return next(new HttpError(400, `Too many files: upload at most ${MAX_BULK_FILES} files at once`, "TOO_MANY_FILES"));
      return next(new HttpError(400, `Upload failed: ${err.message}`, "BAD_UPLOAD"));
    }
    next(err);
  };
}

export function uploadMediaFile(req: Request, res: Response, next: NextFunction) {
  media.single("file")(req, res, (err: unknown) => {
    if (err) return mediaErrors(next)(err);
    if (!req.file) return next(new HttpError(400, "Send the file in the field \"file\"", "NO_FILE"));
    next();
  });
}

export function uploadMediaFiles(req: Request, res: Response, next: NextFunction) {
  media.array("files", MAX_BULK_FILES)(req, res, (err: unknown) => {
    if (err) return mediaErrors(next)(err);
    if (!Array.isArray(req.files) || !req.files.length) return next(new HttpError(400, "Send the files in the field \"files\"", "NO_FILE"));
    next();
  });
}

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
