import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "../utils/HttpError.js";
import { extractFrame } from "./ai.service.js";
import { loadDeviceFileForPlayer } from "./finding.service.js";
import { readStoredFile, saveNamedFile, toPublicUrl } from "./storage.service.js";

// ─────────────────────────────────────────────────────────────
// لقطات (فريمات) من فيديوهات الكاميرا.
// اللقطة بتتعرف بـ: الفيديو + رقم الفريم.
//   - نفس الفريم دايماً نفس الصورة، فبنطلّعه مرة وحدة وبنحفظه:
//       uploads/frames/<بصمة الفيديو>_<رقم الفريم>.png
//   - أول مرة بنعرف fps وعدد الفريمات وبنحفظهم (cache/video/...json)،
//     فبعدها بنحسب رقم الفريم لحالنا وما بنرجع للـPython إذا اللقطة محفوظة.
// ─────────────────────────────────────────────────────────────

const META_DIR = path.resolve("cache", "video");
const VERSION = "v1";

type VideoMeta = { fps: number; frames: number };

export type Frame = {
  key: string; // مفتاح صورة اللقطة بالتخزين
  index: number; // رقم الفريم
  time: number; // وقته الحقيقي بالثواني
  width: number;
  height: number;
  fps: number; // فريمات بالثانية (للفرونت: زر فريم لقدّام/لورا)
};

const videoId = (videoKey: string) => createHash("sha1").update(`${VERSION}|${videoKey}`).digest("hex");
const frameName = (id: string, index: number) => `${id}_${index}.png`;

async function readMeta(id: string): Promise<VideoMeta | null> {
  try {
    return JSON.parse(await readFile(path.join(META_DIR, `${id}.json`), "utf-8")) as VideoMeta;
  } catch {
    return null;
  }
}

async function writeMeta(id: string, meta: VideoMeta) {
  await mkdir(META_DIR, { recursive: true });
  await writeFile(path.join(META_DIR, `${id}.json`), JSON.stringify(meta), "utf-8");
}

// عرض وطول الصورة من رأس ملف الـPNG نفسه (بدون مكتبة)
function pngSize(png: Buffer) {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// 7.4 ← "00:07.400"
export function formatTime(sec: number) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
}

// فيديو من كاميرا/جهاز، بشرط اللاعب يقدر يشوفه (نفس فحص ملفات الأجهزة)
export async function loadVideoForPlayer(userId: bigint, evidenceId: bigint) {
  const { file, progress } = await loadDeviceFileForPlayer(userId, evidenceId);
  if (file.media_type !== "video" || !file.file_url) {
    throw new HttpError(422, "This file is not a video", "NOT_A_VIDEO");
  }
  return { file, progress, videoKey: file.file_url };
}

// إذا طلبين إجو لنفس اللقطة بنفس اللحظة، بيستنوا نفس الشغل
const inFlight = new Map<string, Promise<Frame>>();

async function extractAndStore(id: string, videoKey: string, time: number): Promise<Frame> {
  const r = await extractFrame(await readStoredFile(videoKey), time);
  await writeMeta(id, { fps: r.fps, frames: r.frames });
  const key = await saveNamedFile(r.png, "frames", frameName(id, r.index));
  return { key, index: r.index, time: r.time, width: r.width, height: r.height, fps: r.fps };
}

/** لقطة من الفيديو عند وقت معين (بتتقرب لأقرب فريم). */
export async function getFrame(videoKey: string, time: number): Promise<Frame> {
  const id = videoId(videoKey);
  const meta = await readMeta(id);
  let jobKey = `${id}@${time}`;

  if (meta) {
    const duration = meta.frames / meta.fps;
    if (time > duration + 1e-3) {
      throw new HttpError(422, `Time is after the end of the video (${duration.toFixed(2)}s)`, "TIME_OUT_OF_RANGE");
    }
    const index = Math.min(Math.round(time * meta.fps), meta.frames - 1);
    const key = `frames/${frameName(id, index)}`;

    // محفوظة من قبل؟ ما في داعي للـPython
    const saved = await readStoredFile(key).catch(() => null);
    if (saved) return { key, index, time: index / meta.fps, fps: meta.fps, ...pngSize(saved) };

    time = index / meta.fps; // بنطلب الفريم بالضبط
    jobKey = `${id}_${index}`;
  }

  let job = inFlight.get(jobKey);
  if (!job) {
    job = extractAndStore(id, videoKey, time).finally(() => inFlight.delete(jobKey));
    inFlight.set(jobKey, job);
  }
  return job;
}

// POST /api/videos/:evidenceId/frame — اللاعب كبس "Capture frame"
export async function captureFrame(userId: bigint, evidenceId: bigint, time: number) {
  const { file, videoKey } = await loadVideoForPlayer(userId, evidenceId);
  const frame = await getFrame(videoKey, time);
  return {
    evidence_id: file.evidence_id.toString(),
    video_title: file.title,
    frame_index: frame.index,
    time: frame.time,
    time_label: formatTime(frame.time),
    image_url: toPublicUrl(frame.key),
    width: frame.width,
    height: frame.height,
    fps: frame.fps,
  };
}
