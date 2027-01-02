import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";
import {
  containerKind,
  findRegionAt,
  getPlayerProgress,
  loadSceneForPlayer,
  matchRegion,
  splitDetails,
  unlockByClue,
} from "./scene.service.js";
import { cropImage, ocrImage, padBox, type Box } from "./ai.service.js";
import { getCachedOcr, hasReadablePage } from "./ocr.service.js";
import { hasOpenedContainer, isLockedFor } from "./lock.service.js";
import { formatTime, getFrame, loadVideoForPlayer } from "./frame.service.js";
import { copyStoredFile, readStoredFile, removeStoredFile, saveFile, toPublicUrl } from "./storage.service.js";
import { requirePlayerProgress, visiblePersons, visiblePosts } from "./player-access.service.js";
import type { SaveFindingInput } from "../validators/finding.validator.js";


type NewFinding = {
  progressId: bigint;
  caseId: bigint;
  title: string;
  description: string | null;
  mediaType: string;
  fileUrl: string | null;
  thumbnailUrl: string | null;
  createdVia: "manual" | "scene_selection" | "enhance" | "ocr" | "lab_comparison" | "social_clue";
  srcEvidenceId?: bigint;
  srcComparisonId?: bigint;
  srcSceneId?: bigint;
  srcPostId?: bigint;
  sel?: Box;
  cropKey?: string;
  matchedRegionId?: bigint;
  clueId?: bigint;
  ocrText?: string;

  findExisting?: (db: Db) => Promise<SavedResult | null>;
  onCreated?: (db: Db, evidenceId: bigint) => Promise<void>;
};

type Db = Prisma.TransactionClient;

type SavedResult = {
  finding_id: string;
  display_code: string;
  title: string;
  image_url: string | null;
  already_saved: true;
  notifications: string[];
  text?: string;
};


class DuplicateFinding extends Error {
  constructor(readonly existing: SavedResult) {
    super("Finding already saved");
  }
}


export async function createFinding(f: NewFinding) {
  return prisma.$transaction(async (tx) => {
   
    await tx.$queryRaw`SELECT 1 FROM case_progress WHERE progress_id = ${f.progressId} FOR UPDATE`;
    if (f.findExisting) {
      const existing = await f.findExisting(tx);
      if (existing) throw new DuplicateFinding(existing);
    }

    const progress = await tx.case_progress.update({
      where: { progress_id: f.progressId },
      data: { finding_seq: { increment: 1 }, last_activity_at: new Date() },
      select: { finding_seq: true, points_remaining: true },
    });
    const displayCode = `F-${String(progress.finding_seq).padStart(3, "0")}`;

    const evidence = await tx.evidence_items.create({
      data: {
        case_id: f.caseId,
        origin_type: "investigator",
        progress_id: f.progressId,
        media_type: f.mediaType,
        title: f.title,
        description: f.description,
        source: "Investigator",
        file_url: f.fileUrl,
        thumbnail_url: f.thumbnailUrl,
      },
    });

    await tx.findings.create({
      data: {
        evidence_id: evidence.evidence_id,
        progress_id: f.progressId,
        display_code: displayCode,
        created_via: f.createdVia,
        src_evidence_id: f.srcEvidenceId,
        src_scene_id: f.srcSceneId,
        src_post_id: f.srcPostId,
        src_comparison_id: f.srcComparisonId,
        sel_x: f.sel?.x,
        sel_y: f.sel?.y,
        sel_w: f.sel?.w,
        sel_h: f.sel?.h,
        crop_url: f.cropKey,
        ocr_text: f.ocrText,
        matched_region_id: f.matchedRegionId,
        clue_id: f.clueId,
      },
    });

    if (f.onCreated) await f.onCreated(tx, evidence.evidence_id);

    const notifications = f.clueId ? await unlockByClue(f.progressId, f.caseId, f.clueId, tx) : [];

    await tx.progress_activity.create({
      data: {
        progress_id: f.progressId,
        action_type: "save_finding",
        points_delta: 0,
        points_after: progress.points_remaining,
        ref_evidence_id: evidence.evidence_id,
        description: `Saved ${displayCode}`,
      },
    });

    return { evidenceId: evidence.evidence_id, displayCode, notifications };
  });
}

async function heal<T extends { finding_id: string; notifications: string[] }>(saved: T): Promise<T> {
  const row = await prisma.findings.findFirst({
    where: { evidence_id: BigInt(saved.finding_id) },
    select: {
      clue_id: true,
      progress_id: true,
      evidence_items_findings_evidence_id_progress_idToevidence_items: { select: { case_id: true } },
    },
  });
  if (!row?.clue_id) return saved;
  const notifications = await unlockByClue(
    row.progress_id,
    row.evidence_items_findings_evidence_id_progress_idToevidence_items.case_id,
    row.clue_id,
  );
  return { ...saved, notifications };
}

async function createUnlessSaved(f: NewFinding, tempFiles: (string | null | undefined)[]) {
  try {
    return { created: await createFinding(f), existing: null };
  } catch (err) {
    if (!(err instanceof DuplicateFinding)) throw err;
    for (const file of new Set(tempFiles)) {
      if (file) await removeStoredFile(file).catch(() => undefined);
    }
    return { created: null, existing: err.existing };
  }
}


export async function loadDeviceFileForPlayer(userId: bigint, evidenceId: bigint) {
  const file = await prisma.evidence_items.findUnique({ where: { evidence_id: evidenceId } });
 
  const container = file?.container_clue_id
    ? await prisma.clues.findUnique({
        where: { clue_id: file.container_clue_id },
        select: { clue_id: true, code: true },
      })
    : null;
  if (!file || file.origin_type !== "police" || !container || !containerKind(container.code)) {
    throw new HttpError(404, "File not found", "FILE_NOT_FOUND");
  }

  const progress = await getPlayerProgress(userId, file.case_id);

  if (file.is_hidden_initially) {
    const unlocked = await prisma.progress_unlocks.findFirst({
      where: {
        progress_id: progress.progress_id,
        unlock_rules: { unlock_evidence_id: file.evidence_id },
      },
    });
    if (!unlocked) throw new HttpError(404, "File not found", "FILE_NOT_FOUND");
  }

  if (await isLockedFor(progress.progress_id, container.clue_id)) {
    throw new HttpError(404, "File not found", "FILE_NOT_FOUND");
  }

  if (!(await hasOpenedContainer(progress.progress_id, container.clue_id))) {
    throw new HttpError(404, "File not found", "FILE_NOT_FOUND");
  }

  return { file, progress };
}

const round5 = (v: number) => Math.round(v * 1e5) / 1e5;

export function cleanSelection(s: Box): Box {
  if (s.x + s.w > 1 + 1e-6 || s.y + s.h > 1 + 1e-6) {
    throw new HttpError(422, "Selection is outside the image", "SELECTION_OUT_OF_BOUNDS");
  }
  const x = round5(s.x);
  const y = round5(s.y);
  const w = Math.min(round5(s.w), round5(1 - x));
  const h = Math.min(round5(s.h), round5(1 - y));
  if (w <= 0 || h <= 0 || x >= 1 || y >= 1) {
    throw new HttpError(422, "Selection is too small", "SELECTION_TOO_SMALL");
  }
  return { x, y, w, h };
}

async function cropAndStore(stored: string, box: Box) {
  const image = await readStoredFile(stored);
  const crop = await cropImage(image, box);
  return saveFile(crop.png, "findings", "png");
}


async function saveDeviceFile(userId: bigint, evidenceId: bigint) {
  const { file, progress } = await loadDeviceFileForPlayer(userId, evidenceId);

  const findExisting = async (db: Db = prisma): Promise<SavedResult | null> => {
    const existing = await db.findings.findFirst({
      where: {
        progress_id: progress.progress_id,
        src_evidence_id: file.evidence_id,
        created_via: "manual",
        sel_x: null,
      },
      select: {
        evidence_id: true,
        display_code: true,
        evidence_items_findings_evidence_id_progress_idToevidence_items: { select: { file_url: true } },
      },
    });
    if (!existing) return null;
    return {
      finding_id: existing.evidence_id.toString(),
      display_code: existing.display_code,
      title: file.title,
      image_url: toPublicUrl(existing.evidence_items_findings_evidence_id_progress_idToevidence_items.file_url),
      already_saved: true,
      notifications: [],
    };
  };
  const before = await findExisting();
  if (before) return heal(before);

  const fileUrl = file.file_url ? await copyStoredFile(file.file_url, "findings") : null;
  const thumbnailUrl =
    file.thumbnail_url && file.thumbnail_url !== file.file_url
      ? await copyStoredFile(file.thumbnail_url, "findings")
      : file.thumbnail_url
        ? fileUrl
        : null;

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: file.case_id,
      title: file.title,
      description: file.description,
      mediaType: file.media_type,
      fileUrl,
      thumbnailUrl,
      createdVia: "manual",
      srcEvidenceId: file.evidence_id,
      findExisting,
    },

    [fileUrl !== file.file_url ? fileUrl : null, thumbnailUrl !== file.thumbnail_url ? thumbnailUrl : null],
  );
  if (!created) return heal(existing!);

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title: file.title,
    image_url: toPublicUrl(fileUrl),
    already_saved: false,
    notifications: [] as string[],
  };
}


async function saveSceneObject(
  userId: bigint,
  input: { scene_id: bigint; x: number; y: number; tolerance: number },
) {
  const { scene, progress } = await loadSceneForPlayer(userId, input.scene_id);

  const region = await findRegionAt(scene.scene_id, input.x, input.y, input.tolerance);
  if (!region) throw new HttpError(404, "Nothing to save at this spot", "NOTHING_HERE");

  const { title, details } = splitDetails(region.observed_details);
  const name = title ?? "Scene object";

  const findExisting = async (db: Db = prisma): Promise<SavedResult | null> => {
    const existing = await db.findings.findFirst({
      where: {
        progress_id: progress.progress_id,
        src_scene_id: scene.scene_id,
        matched_region_id: region.region_id,
        sel_x: null,
      },
      select: { evidence_id: true, display_code: true, crop_url: true },
    });
    if (!existing) return null;
    return {
      finding_id: existing.evidence_id.toString(),
      display_code: existing.display_code,
      title: name,
      image_url: toPublicUrl(existing.crop_url),
      already_saved: true,
      notifications: [],
    };
  };
  const before = await findExisting();
  if (before) return heal(before);

  const cropKey = await cropAndStore(
    scene.image_url,
    padBox({ x: region.x.toNumber(), y: region.y.toNumber(), w: region.w.toNumber(), h: region.h.toNumber() }),
  );

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: scene.case_id,
      title: name,
      description: details,
      mediaType: "object",
      fileUrl: cropKey,
      thumbnailUrl: cropKey,
      createdVia: "scene_selection",
      srcSceneId: scene.scene_id,
      cropKey,
      matchedRegionId: region.region_id,
      clueId: region.clue_id ?? undefined,
      findExisting,
    },
    [cropKey],
  );
  if (!created) return heal(existing!);

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title: name,
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
  };
}

async function findSameSelection(opts: {
  progressId: bigint;
  src: { src_scene_id: bigint } | { src_evidence_id: bigint } | { src_post_id: bigint };
  createdVia: string;
  title: string;
  sel: Box;
  matchedRegionId?: bigint | null;
}, db: Db = prisma): Promise<SavedResult | null> {
  const rows = await db.findings.findMany({
    where: {
      progress_id: opts.progressId,
      ...opts.src,
      created_via: opts.createdVia,
      sel_x: { not: null },
    },
    select: {
      evidence_id: true,
      display_code: true,
      crop_url: true,
      ocr_text: true,
      matched_region_id: true,
      sel_x: true,
      sel_y: true,
      sel_w: true,
      sel_h: true,
      evidence_items_findings_evidence_id_progress_idToevidence_items: { select: { title: true } },
    },
  });

  const same = rows.find((r) => {
    const rowTitle = r.evidence_items_findings_evidence_id_progress_idToevidence_items.title;
    if (opts.matchedRegionId && r.matched_region_id === opts.matchedRegionId) return true;
    if (rowTitle !== opts.title) return false;
    const box = {
      x: Number(r.sel_x),
      y: Number(r.sel_y ?? 0),
      w: Number(r.sel_w ?? 0),
      h: Number(r.sel_h ?? 0),
    };
    const overlap = intersection(opts.sel, box);
    const union = area(opts.sel) + area(box) - overlap;
    return union > 0 && overlap / union >= 0.8;
  });
  if (!same) return null;

  return {
    finding_id: same.evidence_id.toString(),
    display_code: same.display_code,
    title: same.evidence_items_findings_evidence_id_progress_idToevidence_items.title,
    image_url: toPublicUrl(same.crop_url),
    already_saved: true,
    notifications: [],
    ...(same.ocr_text ? { text: same.ocr_text } : {}),
  };
}

async function saveSceneArea(userId: bigint, input: { scene_id: bigint } & Box) {
  const sel = cleanSelection(input);
  const { scene, progress } = await loadSceneForPlayer(userId, input.scene_id);

  const match = await matchRegion({ scene_id: scene.scene_id }, sel);

  const same = (db: Db = prisma) =>
    findSameSelection(
      {
        progressId: progress.progress_id,
        src: { src_scene_id: scene.scene_id },
        createdVia: "scene_selection",
        title: "Scene selection",
        sel,
        matchedRegionId: match?.region_id,
      },
      db,
    );
  const again = await same();
  if (again) return heal(again);

  const cropKey = await cropAndStore(scene.image_url, sel);

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: scene.case_id,
      title: "Scene selection", 
      description: null,
      mediaType: "image",
      fileUrl: cropKey,
      thumbnailUrl: cropKey,
      createdVia: "scene_selection",
      srcSceneId: scene.scene_id,
      sel,
      cropKey,
      matchedRegionId: match?.region_id,
      clueId: match?.clue_id ?? undefined,
      findExisting: same,
    },
    [cropKey],
  );
  if (!created) return heal(existing!);

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title: "Scene selection",
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
  };
}

async function saveFileArea(userId: bigint, input: { evidence_id: bigint } & Box) {
  const sel = cleanSelection(input);
  const { file, progress } = await loadDeviceFileForPlayer(userId, input.evidence_id);

  if (!hasReadablePage(file) || !file.file_url) {
    throw new HttpError(422, "You can only select an area inside an image or a document", "NOT_SELECTABLE");
  }


  const match = await matchRegion({ evidence_id: file.evidence_id }, sel);
  const title = `Selection · ${file.title}`;

  const same = (db: Db = prisma) =>
    findSameSelection(
      {
        progressId: progress.progress_id,
        src: { src_evidence_id: file.evidence_id },
        createdVia: "manual",
        title,
        sel,
        matchedRegionId: match?.region_id,
      },
      db,
    );
  const again = await same();
  if (again) return heal(again);

  const cropKey = await cropAndStore(file.file_url, sel);

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: file.case_id,
      title,
      description: null,
      mediaType: "image",
      fileUrl: cropKey,
      thumbnailUrl: cropKey,
      createdVia: "manual",
      srcEvidenceId: file.evidence_id,
      sel,
      cropKey,
      matchedRegionId: match?.region_id,
      clueId: match?.clue_id ?? undefined,
      findExisting: same,
    },
    [cropKey],
  );
  if (!created) return heal(existing!);

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title,
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
  };
}

const center = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const contains = (b: Box, p: { x: number; y: number }) =>
  p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
const area = (b: Box) => b.w * b.h;

function intersection(a: Box, b: Box) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}


async function matchTextRegion(evidenceId: bigint, sel: Box) {
  const regions = await prisma.image_regions.findMany({
    where: { evidence_id: evidenceId, region_type: "text" },
  });
  let best: (typeof regions)[number] | null = null;
  let bestCoverage = 0;
  for (const r of regions) {
    const box = { x: r.x.toNumber(), y: r.y.toNumber(), w: r.w.toNumber(), h: r.h.toNumber() };
    const coverage = intersection(sel, box) / area(box);
    if (coverage >= 0.6 && area(sel) <= area(box) * 4 && coverage > bestCoverage) {
      best = r;
      bestCoverage = coverage;
    }
  }
  return best;
}

async function saveTextSelection(userId: bigint, input: { evidence_id: bigint } & Box) {
  const sel = cleanSelection(input);
  const { file, progress } = await loadDeviceFileForPlayer(userId, input.evidence_id);
  if (!hasReadablePage(file) || !file.file_url) {
    throw new HttpError(422, "You can only read text from an image or a document", "NOT_READABLE");
  }

  const page = await getCachedOcr(file.file_url);
  const picked = page.lines
    .map((l) => ({ text: l.text, box: { x: l.box[0], y: l.box[1], w: l.box[2], h: l.box[3] } }))
    .filter((l) => contains(sel, center(l.box)));
  let lines = picked.map((l) => l.text);

  const match = await matchTextRegion(file.evidence_id, sel);
  if (match?.revealed_text) {
    const regionBox = { x: match.x.toNumber(), y: match.y.toNumber(), w: match.w.toNumber(), h: match.h.toNumber() };
    const i = picked.findIndex((l) => contains(regionBox, center(l.box)));
    if (i >= 0) lines[i] = match.revealed_text;
    else lines = [...lines, match.revealed_text];
  }

  if (lines.length === 0) {
    const direct = await ocrImage(await readStoredFile(file.file_url), { box: sel });
    lines = direct.lines.map((l) => l.text);
  }
  if (lines.length === 0) {
    throw new HttpError(422, "No readable text in this selection", "NO_TEXT_FOUND");
  }

  const text = lines.join("\n");
  const title = `Text · ${file.title}`;

  const same = (db: Db = prisma) =>
    findSameSelection(
      {
        progressId: progress.progress_id,
        src: { src_evidence_id: file.evidence_id },
        createdVia: "ocr",
        title,
        sel,
        matchedRegionId: match?.region_id,
      },
      db,
    );
  const again = await same();
  if (again) return heal(again);

  const cropKey = await cropAndStore(file.file_url, sel); 

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: file.case_id,
      title,
      description: text,
      mediaType: "document",
      fileUrl: cropKey,
      thumbnailUrl: cropKey,
      createdVia: "ocr",
      srcEvidenceId: file.evidence_id,
      sel,
      cropKey,
      matchedRegionId: match?.region_id,
      clueId: match?.clue_id ?? undefined,
      ocrText: text,
      findExisting: same,
    },
    [cropKey],
  );
  if (!created) return heal(existing!);

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title,
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
    text,
  };
}

async function saveVideoFrame(userId: bigint, input: { evidence_id: bigint; time: number; box?: Box }) {
  const { file, progress, videoKey } = await loadVideoForPlayer(userId, input.evidence_id);
  const frame = await getFrame(videoKey, input.time);
  const at = formatTime(frame.time);
  const description = `Captured from "${file.title}" at ${at}`;

  if (!input.box) {
    const existing = await prisma.findings.findFirst({
      where: { progress_id: progress.progress_id, src_evidence_id: file.evidence_id, crop_url: frame.key, sel_x: null },
      select: { evidence_id: true, display_code: true },
    });
    const title = `Frame ${at} · ${file.title}`;
    if (existing) {
      return {
        finding_id: existing.evidence_id.toString(),
        display_code: existing.display_code,
        title,
        image_url: toPublicUrl(frame.key),
        already_saved: true,
        notifications: [] as string[],
      };
    }
    const created = await createFinding({
      progressId: progress.progress_id,
      caseId: file.case_id,
      title,
      description,
      mediaType: "image",
      fileUrl: frame.key,
      thumbnailUrl: frame.key,
      createdVia: "manual",
      srcEvidenceId: file.evidence_id,
      cropKey: frame.key,
    });
    return {
      finding_id: created.evidenceId.toString(),
      display_code: created.displayCode,
      title,
      image_url: toPublicUrl(frame.key),
      already_saved: false,
      notifications: [] as string[],
    };
  }

 
  const sel = cleanSelection(input.box);
  const match = await matchRegion({ evidence_id: file.evidence_id }, sel);
  const cropKey = await cropAndStore(frame.key, sel);
  const title = `Selection · frame ${at}`;

  const created = await createFinding({
    progressId: progress.progress_id,
    caseId: file.case_id,
    title,
    description,
    mediaType: "image",
    fileUrl: cropKey,
    thumbnailUrl: cropKey,
    createdVia: "manual",
    srcEvidenceId: file.evidence_id,
    sel,
    cropKey,
    matchedRegionId: match?.region_id,
    clueId: match?.clue_id ?? undefined,
  });

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title,
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
  };
}

async function saveFrameText(userId: bigint, input: { evidence_id: bigint; time: number } & Box) {
  const sel = cleanSelection(input);
  const { file, progress, videoKey } = await loadVideoForPlayer(userId, input.evidence_id);
  const frame = await getFrame(videoKey, input.time);
  const at = formatTime(frame.time);

 
  const read = await ocrImage(await readStoredFile(frame.key), { box: sel });
  let lines = read.lines.map((l) => l.text);


  const match = await matchTextRegion(file.evidence_id, sel);
  if (match?.revealed_text) lines = [match.revealed_text];

  if (lines.length === 0) {
    throw new HttpError(422, "No readable text in this selection", "NO_TEXT_FOUND");
  }

  const text = lines.join("\n");
  const title = `Text · frame ${at}`;

  const same = (db: Db = prisma) =>
    findSameSelection(
      {
        progressId: progress.progress_id,
        src: { src_evidence_id: file.evidence_id },
        createdVia: "ocr",
        title,
        sel,
        matchedRegionId: match?.region_id,
      },
      db,
    );
  const again = await same();
  if (again) return heal(again);

  const cropKey = await cropAndStore(frame.key, sel);

  const { created, existing } = await createUnlessSaved(
    {
      progressId: progress.progress_id,
      caseId: file.case_id,
      title,
      description: text,
      mediaType: "document",
      fileUrl: cropKey,
      thumbnailUrl: cropKey,
      createdVia: "ocr",
      srcEvidenceId: file.evidence_id,
      sel,
      cropKey,
      matchedRegionId: match?.region_id,
      clueId: match?.clue_id ?? undefined,
      ocrText: text,
      findExisting: same,
    },
    [cropKey],
  );
  if (!created) return heal(existing!);

  const notifications = created.notifications;

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title,
    image_url: toPublicUrl(cropKey),
    already_saved: false,
    notifications,
    text,
  };
}

// A picture of a social post: all of it, or the part the player drew. The post must be one this player
// sees now (its author too); the finding keeps its own copy of the picture.
async function savePost(userId: bigint, input: { case_id: bigint; post_id: bigint; box?: Box }) {
  const scope = await requirePlayerProgress(userId, input.case_id);
  const post = await prisma.social_posts.findFirst({
    where: { AND: [visiblePosts(scope), { post_id: input.post_id, persons: visiblePersons(scope) }] },
    select: { post_id: true, caption: true, platform: true, image_url: true, persons: { select: { full_name: true } } },
  });
  if (!post) throw new HttpError(404, "Post not found", "POST_NOT_FOUND");
  if (!post.image_url) throw new HttpError(422, "This post has no picture to save", "POST_WITHOUT_PICTURE");

  const sel = input.box ? cleanSelection(input.box) : null;
  const match = await matchRegion({ post_id: post.post_id }, sel ?? { x: 0, y: 0, w: 1, h: 1 });
  const title = `${sel ? "Selection" : "Photo"} · post by ${post.persons.full_name}`.slice(0, 200);

  const same = async (db: Db = prisma): Promise<SavedResult | null> => {
    const src = { src_post_id: post.post_id };
    if (sel) {
      return findSameSelection(
        { progressId: scope.progressId, src, createdVia: "social_clue", title, sel, matchedRegionId: match?.region_id },
        db,
      );
    }
    const row = await db.findings.findFirst({
      where: { progress_id: scope.progressId, ...src, created_via: "social_clue", sel_x: null },
      select: { evidence_id: true, display_code: true, crop_url: true },
    });
    return row && {
      finding_id: row.evidence_id.toString(), display_code: row.display_code, title,
      image_url: toPublicUrl(row.crop_url), already_saved: true, notifications: [],
    };
  };
  const again = await same();
  if (again) return heal(again);

  const key = sel ? await cropAndStore(post.image_url, sel) : await copyStoredFile(post.image_url, "findings");
  const { created, existing } = await createUnlessSaved(
    {
      progressId: scope.progressId,
      caseId: scope.caseId,
      title,
      description: post.caption,
      mediaType: "image",
      fileUrl: key,
      thumbnailUrl: key,
      createdVia: "social_clue",
      srcPostId: post.post_id,
      sel: sel ?? undefined,
      cropKey: key,
      matchedRegionId: match?.region_id,
      clueId: match?.clue_id ?? undefined,
      findExisting: same,
    },
    [key !== post.image_url ? key : null],
  );
  if (!created) return heal(existing!);

  return {
    finding_id: created.evidenceId.toString(),
    display_code: created.displayCode,
    title,
    image_url: toPublicUrl(key),
    already_saved: false,
    notifications: created.notifications,
  };
}

export async function saveFinding(userId: bigint, input: SaveFindingInput) {
  switch (input.kind) {
    case "device_file":
      return saveDeviceFile(userId, input.evidence_id);
    case "object":
      return saveSceneObject(userId, input);
    case "scene_area":
      return saveSceneArea(userId, input);
    case "file_area":
      return saveFileArea(userId, input);
    case "text_selection":
      return saveTextSelection(userId, input);
    case "video_frame":
      return saveVideoFrame(userId, input);
    case "frame_text":
      return saveFrameText(userId, input);
    case "post":
      return savePost(userId, input);
  }
}
