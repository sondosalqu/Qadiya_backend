import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env.js";
import { HttpError } from "../utils/HttpError.js";

// ─────────────────────────────────────────────────────────────
// قاعدة التخزين:
//   بالداتا بيس بنحفظ "مفتاح" بس، مثل:  findings/3f2a....png
//   والرابط الكامل بنركّبه لحظة الرد:  PUBLIC_BASE_URL/uploads/findings/3f2a....png
// هيك لو تغير عنوان السيرفر (localhost ← IP الجهاز ← سيرفر حقيقي)
// ما بنلمس الداتا، بس بنغير PUBLIC_BASE_URL بالـ.env
//
// روابط خارجية كاملة (https://res.cloudinary.com/...) بتضل زي ما هي.
// ─────────────────────────────────────────────────────────────

const UPLOADS_DIR = path.resolve("uploads");

// روابط قديمة انحفظت قبل هالتعديل: http://localhost:4000/uploads/... (أو 127.0.0.1 أو IP محلي)
const LEGACY_LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\d{1,3}(\.\d{1,3}){3})(:\d+)?\/uploads\//i;

// بيرجع المفتاح إذا الملف عنا، أو null إذا رابط خارجي
// "/media/abc.jpg" (ملفات سندس) بنفس مجلد uploads، فمفتاحها "abc.jpg"
export function toKey(stored: string): string | null {
  if (LEGACY_LOCAL.test(stored)) return stored.replace(LEGACY_LOCAL, "");
  if (stored.startsWith("/media/")) return stored.slice("/media/".length);
  if (/^https?:\/\//i.test(stored)) return null; // خارجي (Cloudinary...)
  return stored.replace(/^\/?(uploads\/)?/, ""); // "/uploads/x.png" أو "x.png" ← "x.png"
}

// للرد على الفرونت/الجوال: دايماً رابط كامل بيفتح
export function toPublicUrl(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const key = toKey(stored);
  if (key === null) return stored;
  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return `${base}/uploads/${key}`;
}

// قراءة الملف (مفتاح عنا، أو رابط خارجي)
export async function readStoredFile(stored: string): Promise<Buffer> {
  const key = toKey(stored);

  if (key === null) {
    const res = await fetch(stored, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!res?.ok) throw new HttpError(502, "Could not download the image", "FILE_DOWNLOAD_FAILED");
    return Buffer.from(await res.arrayBuffer());
  }

  const full = path.resolve(UPLOADS_DIR, key);
  // حماية: ما بنسمح نطلع برا مجلد uploads (مثل ../../.env)
  if (!full.startsWith(UPLOADS_DIR + path.sep)) {
    throw new HttpError(400, "Invalid file path", "INVALID_PATH");
  }
  try {
    return await readFile(full);
  } catch {
    throw new HttpError(404, "Image file is missing on the server", "FILE_MISSING");
  }
}

// المسار الكامل على الديسك لملف عنا، أو null إذا رابط خارجي
export function localPathOf(stored: string): string | null {
  const key = toKey(stored);
  if (key === null) return null;
  const full = path.resolve(UPLOADS_DIR, key);
  if (!full.startsWith(UPLOADS_DIR + path.sep)) {
    throw new HttpError(400, "Invalid file path", "INVALID_PATH");
  }
  return full;
}

// نسخة جديدة من ملف عنا باسم عشوائي (رابط خارجي بيضل زي ما هو)
export async function copyStoredFile(stored: string, folder: string): Promise<string> {
  if (toKey(stored) === null) return stored;
  const ext = path.extname(stored).slice(1).toLowerCase() || "bin";
  return saveFile(await readStoredFile(stored), folder, ext);
}

// حفظ ملف باسم ثابت (مثلاً لقطات الفيديو: نفس اللقطة = نفس الملف). بيرجع المفتاح.
export async function saveNamedFile(data: Buffer, folder: string, name: string): Promise<string> {
  const dir = path.join(UPLOADS_DIR, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, path.basename(name)), data);
  return `${folder}/${path.basename(name)}`;
}

// حفظ ملف جديد: بيرجع المفتاح (هاد اللي بينحفظ بالداتا بيس)
export async function saveFile(data: Buffer, folder: string, ext: string): Promise<string> {
  const dir = path.join(UPLOADS_DIR, folder);
  await mkdir(dir, { recursive: true });

  const name = `${randomUUID()}.${ext}`;
  await writeFile(path.join(dir, name), data);

  return `${folder}/${name}`;
}

// ═════════════════════════════════════════════════════════════════════
// مؤقت، بيتوحّد بالمرحلة 5.
// تخزين صور وفيديوهات القضايا (خطوة الـMedia بالاستيراد): روابط /media/<uuid> بمجلد uploads.
// بالمرحلة 5 بيصير يستعمل saveFile و toPublicUrl فوق، والداتابيس بتخزن مفتاح بدل الرابط.
// ═════════════════════════════════════════════════════════════════════

/* =====================================================================
   تخزين الملفات (صور وفيديوهات القضايا) ورا interface،
   عشان بعدين نقدر نبدّل الديسك بـ S3 / Cloudinary بدون ما نغيّر الباقي.

   الاسم دايماً UUID عشوائي: ممنوع يكون E-07.jpg، عشان رابط صورة من
   Part B ما يكشف شو هي قبل ما تنفتح للاعب.
   الرابط اللي بيرجع نسبي (/media/…) فما بيتغيّر إذا تغيّر عنوان السيرفر.
   ===================================================================== */

export interface StoredFile {
  url: string;     // "/media/1b9d…e2.jpg" (بينحفظ بالداتابيس)
  key: string;     // "1b9d…e2.jpg" (للحذف)
}

export interface FileStorage {
  save(buffer: Buffer, mime: string): Promise<StoredFile>;
  remove(key: string): Promise<void>;
}

export const MEDIA_PREFIX = "/media/";

const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "video/mp4": "mp4", "video/webm": "webm",
};

// على الديسك بفولدر UPLOAD_DIR، و express.static عليه تحت /media
class DiskStorage implements FileStorage {
  constructor(private readonly dir: string) {}

  async save(buffer: Buffer, mime: string): Promise<StoredFile> {
    const ext = EXT[mime];
    if (!ext) throw new Error(`Cannot store files of type ${mime}`);
    await mkdir(this.dir, { recursive: true });
    const key = `${randomUUID()}.${ext}`;
    await writeFile(path.join(this.dir, key), buffer);
    return { url: `${MEDIA_PREFIX}${key}`, key };
  }

  async remove(key: string): Promise<void> {
    if (!/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(key)) return;     // بس ملفات عملناها إحنا، ولا مرة مسار تاني
    try {
      await unlink(path.join(this.dir, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

export const uploadDir = path.resolve(env.UPLOAD_DIR);
export const storage: FileStorage = new DiskStorage(uploadDir);

/** "/media/abc.jpg" → "abc.jpg" (null if the url is not one of ours) */
export function keyOf(url: string | null | undefined): string | null {
  return url?.startsWith(MEDIA_PREFIX) ? url.slice(MEDIA_PREFIX.length) : null;
}

/** remove several stored files by their urls; a missing file is not an error */
export async function removeUrls(urls: (string | null | undefined)[]): Promise<void> {
  for (const url of urls) {
    const key = keyOf(url);
    if (key) await storage.remove(key);
  }
}
