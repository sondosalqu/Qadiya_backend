import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env.js";
import { HttpError } from "../utils/HttpError.js";
import { signFileLink } from "../utils/signedFiles.js";

const UPLOADS_DIR = path.resolve("uploads");

const LEGACY_LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\d{1,3}(\.\d{1,3}){3})(:\d+)?\/uploads\//i;


export function toKey(stored: string): string | null {
  if (LEGACY_LOCAL.test(stored)) return stored.replace(LEGACY_LOCAL, "");
  if (stored.startsWith("/media/")) return stored.slice("/media/".length);
  if (/^https?:\/\//i.test(stored)) return null; 
  return stored.replace(/^\/?(uploads\/)?/, ""); 
}

export function toPublicUrl(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const key = toKey(stored);
  if (key === null) return stored;
  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return signFileLink(`${base}/uploads/${key}`);
}

export async function readStoredFile(stored: string): Promise<Buffer> {
  const key = toKey(stored);

  if (key === null) {
    const res = await fetch(stored, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!res?.ok) throw new HttpError(502, "Could not download the image", "FILE_DOWNLOAD_FAILED");
    return Buffer.from(await res.arrayBuffer());
  }

  const full = path.resolve(UPLOADS_DIR, key);
 
  if (!full.startsWith(UPLOADS_DIR + path.sep)) {
    throw new HttpError(400, "Invalid file path", "INVALID_PATH");
  }
  try {
    return await readFile(full);
  } catch {
    throw new HttpError(404, "Image file is missing on the server", "FILE_MISSING");
  }
}


export function localPathOf(stored: string): string | null {
  const key = toKey(stored);
  if (key === null) return null;
  const full = path.resolve(UPLOADS_DIR, key);
  if (!full.startsWith(UPLOADS_DIR + path.sep)) {
    throw new HttpError(400, "Invalid file path", "INVALID_PATH");
  }
  return full;
}


export async function removeStoredFile(stored: string): Promise<void> {
  const full = localPathOf(stored);
  if (!full) return;
  try {
    await unlink(full);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function copyStoredFile(stored: string, folder: string): Promise<string> {
  if (toKey(stored) === null) return stored;
  const ext = path.extname(stored).slice(1).toLowerCase() || "bin";
  return saveFile(await readStoredFile(stored), folder, ext);
}

export async function saveNamedFile(data: Buffer, folder: string, name: string): Promise<string> {
  const dir = path.join(UPLOADS_DIR, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, path.basename(name)), data);
  return `${folder}/${path.basename(name)}`;
}

export async function saveFile(data: Buffer, folder: string, ext: string): Promise<string> {
  const dir = path.join(UPLOADS_DIR, folder);
  await mkdir(dir, { recursive: true });

  const name = `${randomUUID()}.${ext}`;
  await writeFile(path.join(dir, name), data);

  return `${folder}/${name}`;
}


export interface StoredFile {
  url: string;     
  key: string;  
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
    if (!/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(key)) return;   
    try {
      await unlink(path.join(this.dir, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

export const uploadDir = path.resolve(env.UPLOAD_DIR);
export const storage: FileStorage = new DiskStorage(uploadDir);


export function keyOf(url: string | null | undefined): string | null {
  return url?.startsWith(MEDIA_PREFIX) ? url.slice(MEDIA_PREFIX.length) : null;
}

export async function removeUrls(urls: (string | null | undefined)[]): Promise<void> {
  for (const url of urls) {
    const key = keyOf(url);
    if (key) await storage.remove(key);
  }
}
