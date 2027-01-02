import { createHash } from "node:crypto";
import sharp from "sharp";
import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";
import { requirePlayerProgress, visibleEvidence, visiblePosts, type PlayerScope } from "./player-access.service.js";
import { compareImages, cropImage, type Box, type CompareResult } from "./ai.service.js";
import { cleanSelection, createFinding, loadDeviceFileForPlayer } from "./finding.service.js";
import { formatTime, getFrame } from "./frame.service.js";
import { iou, unlockByClue } from "./scene.service.js";
import { hasOpenedContainer, isLockedFor } from "./lock.service.js";
import { signedFileUrl } from "./file-access.service.js";
import { readStoredFile, removeStoredFile, saveFile, toPublicUrl } from "./storage.service.js";
import type { CompareBody, LabSource } from "../validators/lab.validator.js";

type Db = Prisma.TransactionClient;
type Mode = "match" | "change";

const FULL: Box = { x: 0, y: 0, w: 1, h: 1 };
const IMAGE_FILE = /\.(png|jpe?g|webp)(\?.*)?$/i;

type Origin = { sceneId?: bigint; evidenceId?: bigint; postId?: bigint; box: Box; regionId?: bigint };

type Resolved = {
  evidenceId: bigint | null;
  postId: bigint | null;
  title: string;
  imageKey: string;
  videoKey: string | null;
  time: number | null;
  box: Box;
  origin: Origin;
};

const isFull = (b: Box) => b.x === 0 && b.y === 0 && b.w === 1 && b.h === 1;

function inside(outer: Box, inner: Box): Box {
  return {
    x: outer.x + inner.x * outer.w,
    y: outer.y + inner.y * outer.h,
    w: inner.w * outer.w,
    h: inner.h * outer.h,
  };
}

async function resolvePost(scope: PlayerScope, src: LabSource, box: Box): Promise<Resolved> {
  const post = await prisma.social_posts.findFirst({
    where: { post_id: src.id, ...visiblePosts(scope) },
    select: { post_id: true, image_url: true, code: true, platform: true },
  });
  if (!post) throw new HttpError(404, "Post not found", "POST_NOT_FOUND");
  if (!post.image_url) throw new HttpError(422, "This post has no photo", "NO_IMAGE");
  return {
    evidenceId: null,
    postId: post.post_id,
    title: post.code ? `Post ${post.code}` : `${post.platform ?? "Social"} post`,
    imageKey: post.image_url,
    videoKey: null,
    time: null,
    box,
    origin: { postId: post.post_id, box },
  };
}

async function resolveEvidence(scope: PlayerScope, src: LabSource, box: Box): Promise<Resolved> {
  const row = await prisma.evidence_items.findUnique({ where: { evidence_id: src.id } });
  if (!row || row.case_id !== scope.caseId) throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");

  let origin: Origin = { evidenceId: row.evidence_id, box };
  let title = row.title;

  if (row.origin_type === "investigator") {
    if (row.progress_id !== scope.progressId) throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
    const finding = await prisma.findings.findUnique({
      where: { evidence_id: row.evidence_id },
      select: {
        display_code: true,
        src_scene_id: true,
        src_evidence_id: true,
        src_post_id: true,
        sel_x: true,
        sel_y: true,
        sel_w: true,
        sel_h: true,
        matched_region_id: true,
      },
    });
    if (finding) {
      title = `${finding.display_code} · ${row.title}`;
      const sel =
        finding.sel_x && finding.sel_y && finding.sel_w && finding.sel_h
          ? { x: finding.sel_x.toNumber(), y: finding.sel_y.toNumber(), w: finding.sel_w.toNumber(), h: finding.sel_h.toNumber() }
          : null;
      const parent = finding.src_scene_id ?? finding.src_evidence_id ?? finding.src_post_id;
      if (parent) {
        origin = {
          sceneId: finding.src_scene_id ?? undefined,
          evidenceId: finding.src_evidence_id ?? undefined,
          postId: finding.src_post_id ?? undefined,
          box: sel ? inside(sel, box) : box,
          regionId: isFull(box) ? (finding.matched_region_id ?? undefined) : undefined,
        };
      }
    }
  } else if (row.origin_type === "police") {
    if (row.container_clue_id) {
      await loadDeviceFileForPlayer(scope.userId, row.evidence_id);
    } else {
      const visible = await prisma.evidence_items.findFirst({
        where: { evidence_id: row.evidence_id, ...visibleEvidence(scope) },
        select: { evidence_id: true },
      });
      if (!visible) throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
    }
  } else {
    throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
  }

  if (!row.file_url) throw new HttpError(422, "This item has no image", "NO_IMAGE");

  if (row.media_type === "video") {
    if (src.time === undefined) throw new HttpError(422, "Pick a moment in the video first", "TIME_REQUIRED");
    const frame = await getFrame(row.file_url, src.time);
    return {
      evidenceId: row.evidence_id,
      postId: null,
      title: `${title} @ ${formatTime(frame.time)}`,
      imageKey: frame.key,
      videoKey: row.file_url,
      time: frame.time,
      box,
      origin,
    };
  }

  if (!IMAGE_FILE.test(row.file_url)) throw new HttpError(422, "This item has no image", "NO_IMAGE");
  return { evidenceId: row.evidence_id, postId: null, title, imageKey: row.file_url, videoKey: null, time: null, box, origin };
}

const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

async function resolveSource(scope: PlayerScope, src: LabSource) {
  const raw = src.box ? cleanSelection(src.box) : FULL;
  const box = { x: r5(raw.x), y: r5(raw.y), w: r5(raw.w), h: r5(raw.h) };
  if (box.x + box.w > 1) box.w = r5(1 - box.x);
  if (box.y + box.h > 1) box.h = r5(1 - box.y);
  const r = src.kind === "post" ? await resolvePost(scope, src, box) : await resolveEvidence(scope, src, box);
  if (r.time !== null) r.time = Math.round(r.time * 1000) / 1000;
  return r;
}

async function cropOf(r: Resolved) {
  const image = await readStoredFile(r.imageKey);
  if (isFull(r.box)) return image;
  return (await cropImage(image, r.box)).png;
}

function sourceKey(r: Resolved) {
  const b = r.box;
  return [r.evidenceId ?? "", r.postId ?? "", r.time ?? "", b.x, b.y, b.w, b.h].join(",");
}

function idempotencyKey(mode: Mode, a: Resolved, b: Resolved) {
  const hash = createHash("sha1").update(`${mode}|${sourceKey(a)}|${sourceKey(b)}`).digest("hex").slice(0, 32);
  return `visual_comparison:${hash}`;
}

type RuleRegion = {
  region_id: bigint;
  scene_id: bigint | null;
  evidence_id: bigint | null;
  post_id: bigint | null;
  x: Prisma.Decimal;
  y: Prisma.Decimal;
  w: Prisma.Decimal;
  h: Prisma.Decimal;
  min_overlap: Prisma.Decimal;
};

function hits(region: RuleRegion, o: Origin) {
  if (o.regionId !== undefined && o.regionId === region.region_id) return true;
  const same =
    (o.sceneId !== undefined && region.scene_id === o.sceneId) ||
    (o.evidenceId !== undefined && region.evidence_id === o.evidenceId) ||
    (o.postId !== undefined && region.post_id === o.postId);
  if (!same) return false;
  const r = { x: region.x.toNumber(), y: region.y.toNumber(), w: region.w.toNumber(), h: region.h.toNumber() };
  return iou(o.box, r) >= region.min_overlap.toNumber();
}

const MIN_CHANGE_IN_REGION = 0.3;

function changeInside(region: RuleRegion, side: Resolved, result: CompareResult) {
  const r = { x: region.x.toNumber(), y: region.y.toNumber(), w: region.w.toNumber(), h: region.h.toNumber() };
  return result.changes.some((c) => {
    const box = inside(side.origin.box, c);
    const ix = Math.max(0, Math.min(box.x + box.w, r.x + r.w) - Math.max(box.x, r.x));
    const iy = Math.max(0, Math.min(box.y + box.h, r.y + r.h) - Math.max(box.y, r.y));
    const smaller = Math.min(box.w * box.h, r.w * r.h);
    return smaller > 0 && (ix * iy) / smaller >= MIN_CHANGE_IN_REGION;
  });
}

async function findRule(caseId: bigint, mode: Mode, a: Resolved, b: Resolved, result: CompareResult) {
  const regionSelect = {
    region_id: true,
    scene_id: true,
    evidence_id: true,
    post_id: true,
    x: true,
    y: true,
    w: true,
    h: true,
    min_overlap: true,
  } as const;
  const rules = await prisma.comparison_rules.findMany({
    where: { case_id: caseId },
    select: {
      rule_id: true,
      min_similarity: true,
      result_clue_id: true,
      image_regions_comparison_rules_region_a_idToimage_regions: { select: regionSelect },
      image_regions_comparison_rules_region_b_idToimage_regions: { select: regionSelect },
    },
    orderBy: { rule_id: "asc" },
  });

  for (const rule of rules) {
    const ra = rule.image_regions_comparison_rules_region_a_idToimage_regions;
    const rb = rule.image_regions_comparison_rules_region_b_idToimage_regions;
    const straight = hits(ra, a.origin) && hits(rb, b.origin);
    const swapped = !straight && hits(ra, b.origin) && hits(rb, a.origin);
    if (!straight && !swapped) continue;
    const passed =
      mode === "change"
        ? changeInside(straight ? rb : ra, b, result)
        : result.similarity >= rule.min_similarity.toNumber();
    if (passed) return rule;
  }
  return null;
}

async function spend(db: Db, progressId: bigint, key: string, description: string) {
  try {
    const rows = await db.$queryRaw<{ points_after: number }[]>`
      SELECT qd_spend_points(${progressId}, 'visual_comparison', ${key}, ${description.slice(0, 255)})::int AS points_after`;
    return rows[0].points_after;
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("not enough points")) {
      throw new HttpError(402, "You don't have enough points", "NOT_ENOUGH_POINTS");
    }
    throw err;
  }
}

async function previousRun(progressId: bigint, key: string) {
  return prisma.progress_activity.findUnique({
    where: { progress_id_idempotency_key: { progress_id: progressId, idempotency_key: key } },
    select: { idempotency_key: true },
  });
}

async function findSame(progressId: bigint, mode: Mode, a: Resolved, b: Resolved) {
  const rows = await prisma.lab_comparisons.findMany({
    where: {
      progress_id: progressId,
      a_evidence_id: a.evidenceId,
      a_post_id: a.postId,
      a_frame_time_sec: a.time,
      a_x: a.box.x,
      a_y: a.box.y,
      a_w: a.box.w,
      a_h: a.box.h,
      b_evidence_id: b.evidenceId,
      b_post_id: b.postId,
      b_frame_time_sec: b.time,
      b_x: b.box.x,
      b_y: b.box.y,
      b_w: b.box.w,
      b_h: b.box.h,
    },
    select: { comparison_id: true, a_crop_url: true, b_crop_url: true, a_adjustments: true },
    orderBy: { created_at: "desc" },
    take: 5,
  });
  return rows.find((r) => modeOf(r) === mode) ?? null;
}

const SAME_MOMENT_SECONDS = 0.5;

type Side = { evidenceId: bigint | null; postId: bigint | null; time: number | null; box: Box };

const num = (v: Prisma.Decimal | null) => (v === null ? null : v.toNumber());

function sideOf(
  evidenceId: bigint | null,
  postId: bigint | null,
  time: Prisma.Decimal | null,
  x: Prisma.Decimal | null,
  y: Prisma.Decimal | null,
  w: Prisma.Decimal | null,
  h: Prisma.Decimal | null,
): Side {
  const box = x !== null && y !== null && w !== null && h !== null ? { x: x.toNumber(), y: y.toNumber(), w: w.toNumber(), h: h.toNumber() } : FULL;
  return { evidenceId, postId, time: num(time), box };
}

function sameSource(r: Resolved, s: Side) {
  if (r.evidenceId !== s.evidenceId || r.postId !== s.postId) return false;
  if ((r.time === null) !== (s.time === null)) return false;
  return r.time === null || s.time === null || Math.abs(r.time - s.time) <= SAME_MOMENT_SECONDS;
}

const sideKey = (s: Side) => [s.evidenceId ?? "", s.postId ?? "", s.time ?? "", s.box.x, s.box.y, s.box.w, s.box.h].join(",");

async function paidPairKey(progressId: bigint, mode: Mode, a: Resolved, b: Resolved) {
  const pair = (x: Resolved, y: Resolved) => ({
    a_evidence_id: x.evidenceId,
    a_post_id: x.postId,
    b_evidence_id: y.evidenceId,
    b_post_id: y.postId,
  });
  const rows = await prisma.lab_comparisons.findMany({
    where: { progress_id: progressId, OR: mode === "match" ? [pair(a, b), pair(b, a)] : [pair(a, b)] },
    select: {
      a_evidence_id: true,
      a_post_id: true,
      a_frame_time_sec: true,
      a_x: true,
      a_y: true,
      a_w: true,
      a_h: true,
      b_evidence_id: true,
      b_post_id: true,
      b_frame_time_sec: true,
      b_x: true,
      b_y: true,
      b_w: true,
      b_h: true,
      a_adjustments: true,
    },
    orderBy: { created_at: "desc" },
    take: 50,
  });

  for (const row of rows) {
    if (modeOf(row) !== mode) continue;
    const ra = sideOf(row.a_evidence_id, row.a_post_id, row.a_frame_time_sec, row.a_x, row.a_y, row.a_w, row.a_h);
    const rb = sideOf(row.b_evidence_id, row.b_post_id, row.b_frame_time_sec, row.b_x, row.b_y, row.b_w, row.b_h);
    const same = (sameSource(a, ra) && sameSource(b, rb)) || (mode === "match" && sameSource(a, rb) && sameSource(b, ra));
    if (!same) continue;
    const hash = createHash("sha1").update(`${mode}|${sideKey(ra)}|${sideKey(rb)}`).digest("hex").slice(0, 32);
    const key = `visual_comparison:${hash}`;
    if (await previousRun(progressId, key)) return key;
  }
  return null;
}

async function requirePoints(scope: PlayerScope) {
  const p = await prisma.case_progress.findUnique({
    where: { progress_id: scope.progressId },
    select: { points_remaining: true, cases: { select: { cost_visual_comparison: true } } },
  });
  if (!p) throw new HttpError(403, "Open this case first", "CASE_NOT_STARTED");
  if (p.points_remaining < p.cases.cost_visual_comparison) {
    throw new HttpError(402, "You don't have enough points", "NOT_ENOUGH_POINTS");
  }
}

const inFlight = new Set<string>();

export async function compare(userId: bigint, caseId: bigint, body: CompareBody) {
  const scope = await requirePlayerProgress(userId, caseId);
  const [a, b] = await Promise.all([resolveSource(scope, body.a), resolveSource(scope, body.b)]);

  const sameVideo = a.videoKey !== null && a.evidenceId === b.evidenceId;
  const mode: Mode = body.mode ?? (sameVideo ? "change" : "match");

  if (sameVideo && a.time === b.time) {
    throw new HttpError(422, "Pick two different moments of the video", "SAME_MOMENT");
  }

  const key = idempotencyKey(mode, a, b);
  const lock = `${scope.progressId}:${key}`;
  if (inFlight.has(lock)) throw new HttpError(409, "This comparison is already running", "COMPARISON_BUSY");
  inFlight.add(lock);

  try {
    const exact = await previousRun(scope.progressId, key);
    const paidKey = exact ? key : await paidPairKey(scope.progressId, mode, a, b);
    const before = paidKey !== null;
    if (!before) await requirePoints(scope);

    const [cropA, cropB] = await Promise.all([cropOf(a), cropOf(b)]);
    const result = await compareImages(cropA, cropB, mode);

    const rule = await findRule(caseId, mode, a, b, result);

    const files: string[] = [];
    const reuse = exact ? await findSame(scope.progressId, mode, a, b) : null;

    const aKey = reuse?.a_crop_url ?? (await saveFile(cropA, "lab", "png"));
    const bKey = reuse?.b_crop_url ?? (await saveFile(cropB, "lab", "png"));
    if (!reuse) files.push(aKey, bKey);
    const overlayKey = result.overlay_png ? await saveFile(Buffer.from(result.overlay_png, "base64"), "lab", "png") : null;

    let saved;
    try {
      saved = await prisma.$transaction(async (tx) => {
        await spend(tx, scope.progressId, paidKey ?? key, `Lab comparison: ${a.title} vs ${b.title}`);

        const report = {
          scores: result.scores ?? null,
          changes: result.changes ?? [],
          overlay: overlayKey,
          analysis: analysisOf(mode, result),
        };
        const data = {
          a_adjustments: { mode, report } as Prisma.InputJsonValue,
          similarity_score: result.similarity,
          similarities: result.similarities,
          differences: result.differences,
          matched_rule_id: rule?.rule_id ?? null,
        };

        const row = reuse
          ? await tx.lab_comparisons.update({ where: { comparison_id: reuse.comparison_id }, data })
          : await tx.lab_comparisons.create({
              data: {
                progress_id: scope.progressId,
                a_evidence_id: a.evidenceId,
                a_post_id: a.postId,
                a_frame_time_sec: a.time,
                a_x: a.box.x,
                a_y: a.box.y,
                a_w: a.box.w,
                a_h: a.box.h,
                a_crop_url: aKey,
                b_evidence_id: b.evidenceId,
                b_post_id: b.postId,
                b_frame_time_sec: b.time,
                b_x: b.box.x,
                b_y: b.box.y,
                b_w: b.box.w,
                b_h: b.box.h,
                b_crop_url: bKey,
                ...data,
              },
            });

        const notifications = rule ? await unlockByClue(scope.progressId, caseId, rule.result_clue_id, tx) : [];
        const p = await tx.case_progress.findUniqueOrThrow({
          where: { progress_id: scope.progressId },
          select: { points_remaining: true },
        });
        return { row, points: p.points_remaining, notifications };
      });
    } catch (err) {
      for (const f of [...files, overlayKey]) if (f) await removeStoredFile(f).catch(() => undefined);
      throw err;
    }

    const cost = before ? 0 : await costOf(caseId);
    return {
      comparison_id: saved.row.comparison_id.toString(),
      mode,
      similarity: result.similarity,
      verdict: result.verdict,
      scores: result.scores,
      similarities: result.similarities,
      differences: result.differences,
      changes: result.changes,
      overlay_url: toPublicUrl(overlayKey),
      a: sourceView(a, aKey),
      b: sourceView(b, bKey),
      time_gap_sec: a.time !== null && b.time !== null ? Math.abs(b.time - a.time) : null,
      cost_charged: cost,
      points_remaining: saved.points,
      notifications: saved.notifications,
      already_paid: before,
      clue_found: !!rule,
      analysis: analysisOf(mode, result),
    };
  } finally {
    inFlight.delete(lock);
  }
}

function analysisOf(mode: Mode, result: CompareResult) {
  if (mode === "change") return "Image alignment (ECC) + difference map (OpenCV)";
  const raw = result as unknown as Record<string, unknown>;
  if (!("embedding_model" in raw)) return null;
  return raw.embedding_model ? "AI model (PP-ShiTuV2) + color, shape and ORB details (OpenCV)" : "OpenCV only (AI model not loaded)";
}

async function costOf(caseId: bigint) {
  const c = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { cost_visual_comparison: true } });
  return c?.cost_visual_comparison ?? 0;
}

function sourceView(r: Resolved, cropKey: string) {
  return {
    title: r.title,
    evidence_id: r.evidenceId?.toString() ?? null,
    post_id: r.postId?.toString() ?? null,
    time: r.time,
    time_label: r.time !== null ? formatTime(r.time) : null,
    box: r.box,
    crop_url: toPublicUrl(cropKey),
  };
}

const historySelect = {
  comparison_id: true,
  a_evidence_id: true,
  a_post_id: true,
  a_frame_time_sec: true,
  a_adjustments: true,
  a_crop_url: true,
  a_x: true,
  a_y: true,
  a_w: true,
  a_h: true,
  b_evidence_id: true,
  b_post_id: true,
  b_frame_time_sec: true,
  b_crop_url: true,
  b_x: true,
  b_y: true,
  b_w: true,
  b_h: true,
  similarity_score: true,
  similarities: true,
  differences: true,
  saved_finding_id: true,
  matched_rule_id: true,
  created_at: true,
  evidence_items_lab_comparisons_a_evidence_idToevidence_items: { select: { title: true } },
  evidence_items_lab_comparisons_b_evidence_idToevidence_items: { select: { title: true } },
  social_posts_lab_comparisons_a_post_idTosocial_posts: { select: { code: true } },
  social_posts_lab_comparisons_b_post_idTosocial_posts: { select: { code: true } },
} as const;

type HistoryRow = Prisma.lab_comparisonsGetPayload<{ select: typeof historySelect }>;

function modeOf(row: { a_adjustments: Prisma.JsonValue }): Mode {
  const adj = row.a_adjustments as { mode?: string } | null;
  return adj?.mode === "change" ? "change" : "match";
}

function verdictFor(mode: Mode, score: number | null, differences: unknown) {
  if (score === null) return null;
  if (mode === "change") {
    return Array.isArray(differences) && differences.length
      ? "Changes detected between the two moments"
      : "No clear change between the two moments";
  }
  if (score >= 0.75) return "Strong potential visual correspondence";
  if (score >= 0.55) return "Possible visual correspondence";
  if (score >= 0.4) return "Weak visual correspondence";
  return "No clear visual correspondence";
}

type Report = { scores?: Record<string, number | null> | null; changes?: unknown[]; overlay?: string | null; analysis?: string | null };

function reportOf(row: { a_adjustments: Prisma.JsonValue }): Report {
  const adj = row.a_adjustments as { report?: Report } | null;
  return adj?.report ?? {};
}

function historyView(row: HistoryRow) {
  const mode = modeOf(row);
  const report = reportOf(row);
  const score = row.similarity_score?.toNumber() ?? null;
  const side = (
    evTitle: string | undefined,
    postCode: string | null | undefined,
    evidenceId: bigint | null,
    postId: bigint | null,
    time: Prisma.Decimal | null,
    crop: string | null,
    box: (Prisma.Decimal | null)[],
  ) => {
    const t = time?.toNumber() ?? null;
    const [x, y, w, h] = box.map((v) => v?.toNumber() ?? null);
    const full = x === 0 && y === 0 && w === 1 && h === 1;
    return {
      title: evTitle ?? (postCode ? `Post ${postCode}` : "Social post"),
      evidence_id: evidenceId?.toString() ?? null,
      post_id: postId?.toString() ?? null,
      time: t,
      time_label: t !== null ? formatTime(t) : null,
      crop_url: toPublicUrl(crop),
      box: x !== null && y !== null && w !== null && h !== null && !full ? { x, y, w, h } : null,
    };
  };
  const a = side(
    row.evidence_items_lab_comparisons_a_evidence_idToevidence_items?.title,
    row.social_posts_lab_comparisons_a_post_idTosocial_posts?.code,
    row.a_evidence_id,
    row.a_post_id,
    row.a_frame_time_sec,
    row.a_crop_url,
    [row.a_x, row.a_y, row.a_w, row.a_h],
  );
  const b = side(
    row.evidence_items_lab_comparisons_b_evidence_idToevidence_items?.title,
    row.social_posts_lab_comparisons_b_post_idTosocial_posts?.code,
    row.b_evidence_id,
    row.b_post_id,
    row.b_frame_time_sec,
    row.b_crop_url,
    [row.b_x, row.b_y, row.b_w, row.b_h],
  );
  return {
    comparison_id: row.comparison_id.toString(),
    mode,
    similarity: score,
    verdict: verdictFor(mode, score, row.differences),
    similarities: row.similarities ?? [],
    differences: row.differences ?? [],
    a,
    b,
    time_gap_sec: a.time !== null && b.time !== null ? Math.abs(b.time - a.time) : null,
    saved_finding_id: row.saved_finding_id?.toString() ?? null,
    created_at: row.created_at,
    scores: report.scores ?? undefined,
    changes: report.changes ?? [],
    overlay_url: report.overlay ? toPublicUrl(report.overlay) : null,
    analysis: report.analysis ?? null,
    clue_found: row.matched_rule_id !== null,
  };
}

export async function listComparisons(userId: bigint, caseId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);
  const [rows, c] = await Promise.all([
    prisma.lab_comparisons.findMany({
      where: { progress_id: scope.progressId },
      select: historySelect,
      orderBy: { created_at: "desc" },
      take: 100,
    }),
    prisma.cases.findUnique({ where: { case_id: caseId }, select: { cost_visual_comparison: true } }),
  ]);
  return { cost: c?.cost_visual_comparison ?? 0, comparisons: rows.map(historyView) };
}

async function pairImage(aKey: string, bKey: string) {
  const height = 360;
  const gap = 12;
  const [a, b] = await Promise.all(
    [aKey, bKey].map(async (k) => {
      const img = await sharp(await readStoredFile(k)).resize({ height, fit: "inside" }).png().toBuffer({ resolveWithObject: true });
      return img;
    }),
  );
  const width = a.info.width + gap + b.info.width;
  return sharp({
    create: { width, height: Math.max(a.info.height, b.info.height), channels: 3, background: "#111418" },
  })
    .composite([
      { input: a.data, left: 0, top: 0 },
      { input: b.data, left: a.info.width + gap, top: 0 },
    ])
    .png()
    .toBuffer();
}

export async function saveComparisonAsFinding(userId: bigint, caseId: bigint, comparisonId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);
  const row = await prisma.lab_comparisons.findFirst({
    where: { comparison_id: comparisonId, progress_id: scope.progressId },
    select: {
      ...historySelect,
      comparison_rules: { select: { result_clue_id: true } },
    },
  });
  if (!row) throw new HttpError(404, "Comparison not found", "COMPARISON_NOT_FOUND");

  const view = historyView(row);
  const existing = async (db: Db) => {
    const f = await db.findings.findFirst({
      where: { progress_id: scope.progressId, src_comparison_id: comparisonId },
      select: { evidence_id: true, display_code: true, crop_url: true },
    });
    if (!f) return null;
    return {
      finding_id: f.evidence_id.toString(),
      display_code: f.display_code,
      title: `Lab: ${view.a.title} vs ${view.b.title}`,
      image_url: toPublicUrl(f.crop_url),
      already_saved: true as const,
      notifications: [] as string[],
    };
  };

  const found = await existing(prisma);
  if (found) return found;
  if (!row.a_crop_url || !row.b_crop_url) throw new HttpError(422, "This comparison has no images", "NO_IMAGE");

  const imageKey = await saveFile(await pairImage(row.a_crop_url, row.b_crop_url), "findings", "png");
  const title = `Lab: ${view.a.title} vs ${view.b.title}`.slice(0, 200);
  const score = view.similarity !== null ? ` (${Math.round(view.similarity * 100)}%)` : "";
  const gap = view.time_gap_sec !== null ? ` · ${view.time_gap_sec.toFixed(1)}s apart` : "";
  const description = [
    `${view.verdict ?? "Lab comparison"}${score}${gap}`,
    (view.similarities as string[]).length ? `Similar: ${(view.similarities as string[]).join(", ")}` : null,
    (view.differences as string[]).length ? `Different: ${(view.differences as string[]).join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const created = await createFinding({
      progressId: scope.progressId,
      caseId,
      title,
      description,
      mediaType: "image",
      fileUrl: imageKey,
      thumbnailUrl: imageKey,
      createdVia: "lab_comparison",
      srcComparisonId: comparisonId,
      cropKey: imageKey,
      clueId: row.comparison_rules?.result_clue_id,
      findExisting: existing,
      onCreated: async (tx, evidenceId) => {
        await tx.lab_comparisons.update({ where: { comparison_id: comparisonId }, data: { saved_finding_id: evidenceId } });
      },
    });
    return {
      finding_id: created.evidenceId.toString(),
      display_code: created.displayCode,
      title,
      image_url: toPublicUrl(imageKey),
      already_saved: false,
      notifications: created.notifications,
    };
  } catch (err) {
    await removeStoredFile(imageKey).catch(() => undefined);
    const dup = err as { existing?: unknown };
    if (dup?.existing) return dup.existing;
    throw err;
  }
}

export async function listSources(userId: bigint, caseId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);

  const [police, mine, posts] = await Promise.all([
    prisma.evidence_items.findMany({
      where: { ...visibleEvidence(scope), media_type: { in: ["image", "video", "document", "object", "digital"] }, file_url: { not: null } },
      select: {
        evidence_id: true,
        code: true,
        title: true,
        media_type: true,
        file_url: true,
        thumbnail_url: true,
        container_clue_id: true,
      },
      orderBy: { evidence_id: "asc" },
    }),
    prisma.findings.findMany({
      where: { progress_id: scope.progressId },
      select: {
        display_code: true,
        evidence_items_findings_evidence_id_progress_idToevidence_items: {
          select: { evidence_id: true, title: true, media_type: true, file_url: true, thumbnail_url: true },
        },
      },
      orderBy: { evidence_id: "asc" },
    }),
    prisma.social_posts.findMany({
      where: { ...visiblePosts(scope), image_url: { not: null } },
      select: { post_id: true, code: true, platform: true, caption: true, image_url: true, posted_at: true },
      orderBy: { post_id: "asc" },
    }),
  ]);

  const containerOk = new Map<string, boolean>();
  const openable = async (clueId: bigint) => {
    const k = clueId.toString();
    if (!containerOk.has(k)) {
      const ok = (await hasOpenedContainer(scope.progressId, clueId)) && !(await isLockedFor(scope.progressId, clueId));
      containerOk.set(k, ok);
    }
    return containerOk.get(k)!;
  };

  const evidence = [];
  for (const e of police) {
    const isVideo = e.media_type === "video";
    if (!isVideo && !IMAGE_FILE.test(e.file_url!)) continue;
    if (e.container_clue_id && !(await openable(e.container_clue_id))) continue;
    const url = e.container_clue_id ? signedFileUrl(e.file_url, e.evidence_id, userId) : toPublicUrl(e.file_url);
    const thumb = e.thumbnail_url
      ? e.container_clue_id
        ? signedFileUrl(e.thumbnail_url, e.evidence_id, userId, "thumb")
        : toPublicUrl(e.thumbnail_url)
      : isVideo
        ? null
        : url;
    evidence.push({
      kind: "evidence" as const,
      id: e.evidence_id.toString(),
      code: e.code,
      title: e.title,
      media_type: isVideo ? "video" : "image",
      url,
      thumbnail_url: thumb,
    });
  }

  const findings = mine
    .map((f) => ({ code: f.display_code, e: f.evidence_items_findings_evidence_id_progress_idToevidence_items }))
    .filter((f) => f.e.file_url && IMAGE_FILE.test(f.e.file_url))
    .map((f) => ({
      kind: "evidence" as const,
      id: f.e.evidence_id.toString(),
      code: f.code,
      title: f.e.title,
      media_type: "image",
      url: toPublicUrl(f.e.file_url),
      thumbnail_url: toPublicUrl(f.e.thumbnail_url ?? f.e.file_url),
    }));

  const social = posts.map((p) => ({
    kind: "post" as const,
    id: p.post_id.toString(),
    code: p.code,
    title: p.caption?.slice(0, 80) || `${p.platform ?? "Social"} post`,
    media_type: "image",
    url: toPublicUrl(p.image_url),
    thumbnail_url: toPublicUrl(p.image_url),
    posted_at: p.posted_at,
  }));

  return { evidence, findings, social };
}