import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { toPublicUrl } from "./storage.service.js";
import type { RegionInput } from "../validators/admin-regions.validator.js";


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

  const [clues, scenes, files, regions] = await Promise.all([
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
      where: { case_id: caseId, origin_type: "police", media_type: { in: ["image", "document", "video"] } },
      select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true, container_clue_id: true },
      orderBy: [{ code: "asc" }, { evidence_id: "asc" }],
    }),
    prisma.image_regions.findMany({
      where: { case_id: caseId, post_id: null },
      select: { ...regionSelect, scene_id: true, evidence_id: true },
      orderBy: { region_id: "asc" },
    }),
  ]);

  const codeOf = new Map(clues.map((c) => [c.clue_id, c.code]));
  const onScene = (id: bigint) => regions.filter((r) => r.scene_id === id).map(toDto);
  const onFile = (id: bigint) => regions.filter((r) => r.evidence_id === id).map(toDto);

  return {
    case: { case_id: kase.case_id.toString(), case_number: kase.case_number, title: kase.title },
    clues: clues.map((c) => ({ clue_id: c.clue_id.toString(), code: c.code, title: c.title })),
    scenes: scenes.map((s) => ({
      scene_id: s.scene_id.toString(),
      title: s.title,
      image_url: toPublicUrl(s.image_url),
      regions: onScene(s.scene_id),
    })),
    files: files.map((f) => ({
      evidence_id: f.evidence_id.toString(),
      code: f.code,
      title: f.title,
      media_type: f.media_type,
      image_url: f.media_type === "video" ? null : toPublicUrl(f.file_url),
      has_file: !!f.file_url,
      container_code: f.container_clue_id ? (codeOf.get(f.container_clue_id) ?? null) : null,
      regions: onFile(f.evidence_id),
    })),
  };
}

type Target = { kind: "scene"; id: bigint } | { kind: "evidence"; id: bigint };

async function loadTarget(target: Target) {
  if (target.kind === "scene") {
    const scene = await prisma.crime_scenes.findUnique({
      where: { scene_id: target.id },
      select: { case_id: true },
    });
    if (!scene) throw new HttpError(404, "Scene not found", "SCENE_NOT_FOUND");
    return { caseId: scene.case_id, where: { scene_id: target.id } };
  }
  const file = await prisma.evidence_items.findUnique({
    where: { evidence_id: target.id },
    select: { case_id: true, origin_type: true },
  });
  if (!file || file.origin_type !== "police") throw new HttpError(404, "Evidence not found", "EVIDENCE_NOT_FOUND");
  return { caseId: file.case_id, where: { evidence_id: target.id } };
}


export async function saveRegions(target: Target, input: RegionInput[]) {
  const { caseId, where } = await loadTarget(target);


  if (target.kind === "scene" && input.some((r) => r.region_type === "text")) {
    throw new HttpError(422, "Text regions belong on files, not on the scene", "TEXT_ON_SCENE");
  }


  const clueIds = [...new Set(input.flatMap((r) => (r.clue_id ? [r.clue_id] : [])))];
  const clues = await prisma.clues.findMany({
    where: { case_id: caseId, clue_id: { in: clueIds } },
    select: { clue_id: true, code: true },
  });
  if (clues.length !== clueIds.length) {
    throw new HttpError(422, "A region is linked to a clue from another case", "CLUE_NOT_IN_CASE");
  }
  const codeOf = new Map(clues.map((c) => [c.clue_id, c.code]));
  for (const r of input) {
    const code = r.clue_id ? codeOf.get(r.clue_id) : undefined;
    if (code && CONTAINER.test(code) && r.region_type !== "area") {
      throw new HttpError(422, `${code} opens something, so its region must be an Area`, "CONTAINER_NOT_AREA");
    }
    if (r.region_type === "text" && !r.revealed_text.trim()) {
      throw new HttpError(422, "Every Text region needs its correct text", "TEXT_WITHOUT_VALUE");
    }
  }

  const existing = await prisma.image_regions.findMany({ where, select: { region_id: true } });
  const existingIds = new Set(existing.map((r) => r.region_id));
  for (const r of input) {
    if (r.region_id && !existingIds.has(r.region_id)) {
      throw new HttpError(422, "A region does not belong to this image", "REGION_NOT_HERE");
    }
  }
  const keep = new Set(input.flatMap((r) => (r.region_id ? [r.region_id] : [])));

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

  await prisma.$transaction([
    prisma.image_regions.deleteMany({
      where: { ...where, region_id: { in: [...existingIds].filter((id) => !keep.has(id)) } },
    }),
    ...input
      .filter((r) => r.region_id)
      .map((r) => prisma.image_regions.update({ where: { region_id: r.region_id! }, data: data(r) })),
    ...input
      .filter((r) => !r.region_id)
      .map((r) =>
        prisma.image_regions.create({
          data: {
            case_id: caseId,
            scene_id: target.kind === "scene" ? target.id : null,
            evidence_id: target.kind === "evidence" ? target.id : null,
            ...data(r),
          },
        }),
      ),
  ]);

  const saved = await prisma.image_regions.findMany({
    where,
    select: regionSelect,
    orderBy: { region_id: "asc" },
  });
  return { regions: saved.map(toDto) };
}
