import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { getCachedOcr } from "./ocr.service.js";
import { formatTime, getFrame } from "./frame.service.js";
import { toPublicUrl } from "./storage.service.js";




async function loadEvidence(evidenceId: bigint) {
  const file = await prisma.evidence_items.findUnique({
    where: { evidence_id: evidenceId },
    select: { evidence_id: true, title: true, media_type: true, file_url: true },
  });
  if (!file) throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
  if (!file.file_url) throw new HttpError(409, "This evidence has no file yet", "EVIDENCE_NO_FILE");
  return { ...file, file_url: file.file_url };
}

export async function evidenceLines(evidenceId: bigint) {
  const file = await loadEvidence(evidenceId);
  if (!["image", "document"].includes(file.media_type)) {
    throw new HttpError(422, "This file has no readable page", "NOT_READABLE");
  }
  const page = await getCachedOcr(file.file_url);
  return {
    evidence_id: file.evidence_id.toString(),
    image_url: toPublicUrl(file.file_url),
    lang: page.lang,
    low_confidence: page.low_confidence,
    lines: page.lines.map((l, index) => ({
      index,
      text: l.text,
      confidence: l.confidence,
      box: { x: l.box[0], y: l.box[1], w: l.box[2], h: l.box[3] },
    })),
  };
}


export async function evidenceFrame(evidenceId: bigint, time: number) {
  const file = await loadEvidence(evidenceId);
  if (file.media_type !== "video") throw new HttpError(422, "This file is not a video", "NOT_A_VIDEO");
  const frame = await getFrame(file.file_url, time);
  return {
    evidence_id: file.evidence_id.toString(),
    frame_index: frame.index,
    time: frame.time,
    time_label: formatTime(frame.time),
    image_url: toPublicUrl(frame.key),
    width: frame.width,
    height: frame.height,
    fps: frame.fps,
  };
}
