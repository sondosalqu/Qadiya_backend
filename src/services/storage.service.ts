import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env.js";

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
