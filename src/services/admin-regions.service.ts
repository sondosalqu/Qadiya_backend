import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { toPublicUrl } from "./storage.service.js";
import { isPictureFile } from "./ocr.service.js";
import type { RegionInput } from "../validators/admin-regions.validator.js";
import { withDraftCase, type Tx } from "./draft-guard.service.js";
import { checkVersion, versionOf } from "./draft-version.service.js";


const CONTAINER = /^(DEV|DOC|BOOK|CCTV)-/;

function splitDetails(s: string | null) {
  const text = (s ?? "").trim();
  const i = text.indexOf(". ");
  if (i === -1) return { title: text.replace(/\.$/, ""), description: "" };
  return { title: text.slice(0, i), description: text.slice(i + 2) };
}

function joinDetails(title: string, description: string) {
  const t = title.trim().replace(/\.+$/, "");
  const d = description.trim();
  if (!t) return d || null;
  return d ? `${t}. ${d}` : `${t}.`;
}

type RegionRow = {
  region_id: bigint;
  region_type: string;
  x: unknown;
  y: unknown;
  w: unknown;
  h: unknown;
  observed_details: string | null;
  revealed_text: string | null;
  clue_id: bigint | null;
  min_overlap: unknown;
};

const regionSelect = {
  region_id: true,
  region_type: true,
  x: true,
  y: true,
  w: true,
  h: true,
  observed_details: true,
  revealed_text: true,
  clue_id: true,
  min_overlap: true,
} as const;

// the version of the regions of one image: what the database holds, never the labels of the page
function regionsVersion(rows: RegionRow[]) {
  return versionOf("regions:v1", {
    regions: [...rows]
      .sort((a, b) => (a.region_id < b.region_id ? -1 : a.region_id > b.region_id ? 1 : 0))
      .map((r) => ({
        id: r.region_id.toString(),
        type: r.region_type,
        x: String(r.x),
        y: String(r.y),
        w: String(r.w),
        h: String(r.h),
        details: r.observed_details,
        text: r.revealed_text,
        clue: r.clue_id?.toString() ?? null,
        overlap: String(r.min_overlap),
      })),
  });
}

function toDto(r: RegionRow) {
  const { title, description } = splitDetails(r.observed_details);
  return {
    region_id: r.region_id.toString(),
    region_type: r.region_type,
    x: Number(r.x),
    y: Number(r.y),
    w: Number(r.w),
    h: Number(r.h),
    title,
    description,
    revealed_text: r.revealed_text ?? "",
    clue_id: r.clue_id?.toString() ?? null,
    min_overlap: Number(r.min_overlap),
  };
}


export async function caseRegions(caseId: bigint) {
  const kase = await prisma.cases.findUnique({
    where: { case_id: caseId },
    select: { case_id: true, case_number: true, title: true },
  });
  if (!kase) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");

  const [clues, scenes, files, posts, regions] = await Promise.all([
    prisma.clues.findMany({
      where: { case_id: caseId },
      select: { clue_id: true, code: true, title: true },
      orderBy: { code: "asc" },
    }),
    prisma.crime_scenes.findMany({
      where: { case_id: caseId },
      select: { scene_id: true, title: true, image_url: true },
      orderBy: [{ display_order: "asc" }, { scene_id: "asc" }],
    }),
    prisma.evidence_items.findMany({
      where: { case_id: caseId, origin_type: "police", media_type: { in: ["image", "document", "video", "digital", "object"] } },
      select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true, container_clue_id: true },
      orderBy: [{ code: "asc" }, { evidence_id: "asc" }],
    }),
    prisma.social_posts.findMany({
      where: { case_id: caseId },
      select: { post_id: true, code: true, caption: true, image_url: true, persons: { select: { full_name: true } } },
      orderBy: { post_id: "asc" },
    }),
    prisma.image_regions.findMany({
      where: { case_id: caseId },
      select: { ...regionSelect, scene_id: true, evidence_id: true, post_id: true },
      orderBy: { region_id: "asc" },
    }),
  ]);

  const codeOf = new Map(clues.map((c) => [c.clue_id, c.code]));
  const rowsOf = (pick: (r: (typeof regions)[number]) => boolean) => regions.filter(pick);
  const onScene = (id: bigint) => rowsOf((r) => r.scene_id === id);
  const onFile = (id: bigint) => rowsOf((r) => r.evidence_id === id);
  const onPost = (id: bigint) => rowsOf((r) => r.post_id === id);
  // digital evidence and objects have a picture to draw on only when their file is one (a screenshot, a photo)
  const drawable = files.filter((f) => !["digital", "object"].includes(f.media_type) || isPictureFile(f.file_url));

  return {
    case: { case_id: kase.case_id.toString(), case_number: kase.case_number, title: kase.title },
    clues: clues.map((c) => ({ clue_id: c.clue_id.toString(), code: c.code, title: c.title })),
    scenes: scenes.map((s) => ({
      scene_id: s.scene_id.toString(),
      title: s.title,
      image_url: toPublicUrl(s.image_url),
      regions: onScene(s.scene_id).map(toDto),
      version: regionsVersion(onScene(s.scene_id)),
    })),
    files: drawable.map((f) => ({
      evidence_id: f.evidence_id.toString(),
      code: f.code,
      title: f.title,
      media_type: f.media_type,
      image_url: f.media_type === "video" ? null : toPublicUrl(f.file_url),
      has_file: !!f.file_url,
      container_code: f.container_clue_id ? (codeOf.get(f.container_clue_id) ?? null) : null,
      regions: onFile(f.evidence_id).map(toDto),
      version: regionsVersion(onFile(f.evidence_id)),
    })),
    posts: posts.map((p) => ({
      post_id: p.post_id.toString(),
      code: p.code,
      author: p.persons.full_name,
      caption: p.caption,
      image_url: toPublicUrl(p.image_url),
      regions: onPost(p.post_id).map(toDto),
      version: regionsVersion(onPost(p.post_id)),
    })),
  };
}

type Target = { kind: "scene"; id: bigint } | { kind: "evidence"; id: bigint } | { kind: "post"; id: bigint };

async function loadTarget(target: Target) {
  if (target.kind === "scene") {
    const scene = await prisma.crime_scenes.findUnique({
      where: { scene_id: target.id },
      select: { case_id: true },
    });
    if (!scene) throw new HttpError(404, "Scene not found", "SCENE_NOT_FOUND");
    return { caseId: scene.case_id, where: { scene_id: target.id } };
  }
  if (target.kind === "post") {
    const post = await prisma.social_posts.findUnique({
      where: { post_id: target.id },
      select: { case_id: true, image_url: true },
    });
    if (!post) throw new HttpError(404, "Post not found", "POST_NOT_FOUND");
    if (!post.image_url) throw new HttpError(422, "This post has no picture", "POST_WITHOUT_PICTURE");
    return { caseId: post.case_id, where: { post_id: target.id } };
  }
  const file = await prisma.evidence_items.findUnique({
    where: { evidence_id: target.id },
    select: { case_id: true, origin_type: true },
  });
  if (!file || file.origin_type !== "police") throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
  return { caseId: file.case_id, where: { evidence_id: target.id } };
}


/**
 * Saves all the regions of one image. Only while the case is a draft, and only over the version the admin opened:
 * the case row is locked, the version is checked and everything is written in one transaction (withDraftCase).
 */
export async function saveRegions(target: Target, input: RegionInput[], ifMatch: string | undefined) {
  const { caseId, where } = await loadTarget(target);

  if (target.kind === "scene" && input.some((r) => r.region_type === "text")) {
    throw new HttpError(422, "Text regions belong on files, not on the scene", "TEXT_ON_SCENE");
  }
  if (target.kind === "post" && input.some((r) => r.region_type === "text")) {
    throw new HttpError(422, "Text regions belong on files, not on a post", "TEXT_ON_POST");
  }
  for (const r of input) {
    if (r.region_type === "text" && !r.revealed_text.trim()) {
      throw new HttpError(422, "Every Text region needs its correct text", "TEXT_WITHOUT_VALUE");
    }
  }

  const data = (r: RegionInput) => ({
    region_type: r.region_type,
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    observed_details: joinDetails(r.title, r.description),
    revealed_text: r.revealed_text.trim() || null,
    clue_id: r.clue_id,
    min_overlap: Math.round(r.min_overlap * 100) / 100,
  });

  const readRows = (tx: Tx) => tx.image_regions.findMany({ where, select: regionSelect, orderBy: { region_id: "asc" } });

  return withDraftCase(
    caseId,
    async (tx) => {
      const rows = await readRows(tx);
      const now = regionsVersion(rows);
      await checkVersion(ifMatch, now, "The regions of this image", () => ({ regions: rows.map(toDto), version: now }));

      const clueIds = [...new Set(input.flatMap((r) => (r.clue_id ? [r.clue_id] : [])))];
      const clues = await tx.clues.findMany({
        where: { case_id: caseId, clue_id: { in: clueIds } },
        select: { clue_id: true, code: true },
      });
      if (clues.length !== clueIds.length) {
        throw new HttpError(422, "A region is linked to a clue from another case", "CLUE_NOT_IN_CASE");
      }
      const codeOf = new Map(clues.map((c) => [c.clue_id, c.code]));
      for (const r of input) {
        const code = r.clue_id ? codeOf.get(r.clue_id) : undefined;
        if (code && CONTAINER.test(code) && target.kind === "post") {
          throw new HttpError(422, `${code} is opened on a scene, so a post cannot hold it`, "CONTAINER_ON_POST");
        }
        if (code && CONTAINER.test(code) && r.region_type !== "area") {
          throw new HttpError(422, `${code} opens something, so its region must be an Area`, "CONTAINER_NOT_AREA");
        }
      }

      const existingIds = new Set(rows.map((r) => r.region_id));
      for (const r of input) {
        if (r.region_id && !existingIds.has(r.region_id)) {
          throw new HttpError(422, "A region does not belong to this image", "REGION_NOT_HERE");
        }
      }
      const keep = new Set(input.flatMap((r) => (r.region_id ? [r.region_id] : [])));

      // deleting a region deletes the Lab pairs that use it (ON DELETE CASCADE): never without saying so
      const gone = [...existingIds].filter((id) => !keep.has(id));
      const used = gone.length
        ? await tx.comparison_rules.count({ where: { OR: [{ region_a_id: { in: gone } }, { region_b_id: { in: gone } }] } })
        : 0;
      if (used) {
        throw new HttpError(409, "A region you removed is part of a Lab comparison. Delete the comparison first", "REGION_IN_COMPARISON");
      }

      if (gone.length) await tx.image_regions.deleteMany({ where: { ...where, region_id: { in: gone } } });
      for (const r of input.filter((x) => x.region_id)) {
        await tx.image_regions.update({ where: { region_id: r.region_id! }, data: data(r) });
      }
      for (const r of input.filter((x) => !x.region_id)) {
        await tx.image_regions.create({
          data: {
            case_id: caseId,
            scene_id: target.kind === "scene" ? target.id : null,
            evidence_id: target.kind === "evidence" ? target.id : null,
            post_id: target.kind === "post" ? target.id : null,
            ...data(r),
          },
        });
      }

      const saved = await readRows(tx);
      return { regions: saved.map(toDto), version: regionsVersion(saved) };
    },
    "Regions",
  );
}