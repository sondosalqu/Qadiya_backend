import sharp from "sharp";
import { HttpError } from "./HttpError.js";

/* فحص ومعالجة الملفات المرفوعة.
   صورة: لازم تكون صورة حقيقية من محتواها (مش بس الامتداد)، بنشيل الـEXIF
         (sharp ما بينسخ الـmetadata إلا إذا طلبناها)، بنصغّر لـ2000px و thumbnail 400px.
   فيديو: mp4 / webm بدون معالجة، بس بنفحص الـmimetype وأول bytes والحجم. */

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_SIDE = 2000;
const THUMB_SIDE = 400;

export type MediaKind = "image" | "video";

export interface ProcessedImage {
  kind: "image";
  mime: "image/jpeg" | "image/png" | "image/webp";
  main: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
}

export interface CheckedVideo {
  kind: "video";
  mime: "video/mp4" | "video/webm";
  main: Buffer;
}

const IMAGE_FORMATS = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

// what the name and the browser claim (the content is checked after)
export function kindOf(fileName: string, mimetype: string): MediaKind | null {
  if (/\.(jpe?g|png|webp)$/i.test(fileName) && /^image\/(jpeg|png|webp)$/.test(mimetype)) return "image";
  if (/\.(mp4|webm)$/i.test(fileName) && /^video\/(mp4|webm)$/.test(mimetype)) return "video";
  // some browsers send application/octet-stream: the content check decides
  if (mimetype === "application/octet-stream") {
    if (/\.(jpe?g|png|webp)$/i.test(fileName)) return "image";
    if (/\.(mp4|webm)$/i.test(fileName)) return "video";
  }
  return null;
}

export async function processImage(buffer: Buffer): Promise<ProcessedImage> {
  if (buffer.length > MAX_IMAGE_BYTES) throw new HttpError(413, "The image is larger than 15 MB", "FILE_TOO_LARGE");
  let format: string | undefined;
  try {
    format = (await sharp(buffer, { failOn: "error" }).metadata()).format;
  } catch {
    throw new HttpError(422, "The file is not a valid image", "NOT_AN_IMAGE");
  }
  if (!format || !(format in IMAGE_FORMATS))
    throw new HttpError(422, "Only JPEG, PNG and WebP images are accepted", "NOT_AN_IMAGE");
  const fmt = format as keyof typeof IMAGE_FORMATS;

  // rotate() applies the EXIF orientation before the EXIF is dropped
  const resize = (side: number) =>
    sharp(buffer, { failOn: "error" }).rotate().resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .toFormat(fmt, fmt === "png" ? {} : { quality: 85 });

  try {
    const { data: main, info } = await resize(MAX_SIDE).toBuffer({ resolveWithObject: true });
    const thumb = await resize(THUMB_SIDE).toBuffer();
    return { kind: "image", mime: IMAGE_FORMATS[fmt], main, thumb, width: info.width, height: info.height };
  } catch {
    throw new HttpError(422, "The image is damaged and cannot be read", "NOT_AN_IMAGE");
  }
}

export function checkVideo(buffer: Buffer, fileName: string): CheckedVideo {
  if (buffer.length > MAX_VIDEO_BYTES) throw new HttpError(413, "The video is larger than 50 MB", "FILE_TOO_LARGE");
  const mp4 = buffer.length > 12 && buffer.toString("latin1", 4, 8) === "ftyp";             // ISO media: "....ftyp"
  const webm = buffer.length > 4 && buffer.readUInt32BE(0) === 0x1a45dfa3;                  // EBML header
  if (/\.mp4$/i.test(fileName) && mp4) return { kind: "video", mime: "video/mp4", main: buffer };
  if (/\.webm$/i.test(fileName) && webm) return { kind: "video", mime: "video/webm", main: buffer };
  throw new HttpError(422, "The file is not a valid MP4 or WebM video", "NOT_A_VIDEO");
}
