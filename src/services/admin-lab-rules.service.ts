import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";
import { toPublicUrl } from "./storage.service.js";
import type { CreateRuleInput, SideInput, UpdateRuleInput } from "../validators/admin-lab-rules.validator.js";

type Db = Prisma.TransactionClient;

const IMAGE_FILE = /\.(png|jpe?g|webp)(\?.*)?$/i;

const regionSelect = {
  region_id: true,
  scene_id: true,
  evidence_id: true,
  post_id: true,
  region_type: true,
  x: true,
  y: true,
  w: true,
  h: true,
  observed_details: true,
  min_overlap: true,
} as const;

type RegionRow = Prisma.image_regionsGetPayload<{ select: typeof regionSelect }>;

const num = (v: Prisma.Decimal) => v.toNumber();

function regionDto(r: RegionRow) {
  return {
    region_id: r.region_id.toString(),
    region_type: r.region_type,
    label: (r.observed_details ?? "").split(". ")[0].replace(/\.$/, "") || `Region ${r.region_id}`,
    x: num(r.x),
    y: num(r.y),
    w: num(r.w),
    h: num(r.h),
    min_overlap: num(r.min_overlap),
  };
}

async function requireCase(db: Db | typeof prisma, caseId: bigint) {
  const kase = await db.cases.findUnique({
    where: { case_id: caseId },
    select: { case_id: true, case_number: true, title: true, publish_status: true },
  });
  if (!kase) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  return kase;
}

function requireDraft(kase: { publish_status: string }) {
  if (kase.publish_status !== "draft") {
    throw new HttpError(409, "This case is published, so its lab pairs are read-only", "NOT_A_DRAFT");
  }
}

export async function caseRules(caseId: bigint) {
  const kase = await requireCase(prisma, caseId);
  const [clues, scenes, files, posts, regions, rules] = await Promise.all([
    prisma.clues.findMany({ where: { case_id: caseId }, select: { clue_id: true, code: true, title: true }, orderBy: { code: "asc" } }),
    prisma.crime_scenes.findMany({
      where: { case_id: caseId },
      select: { scene_id: true, title: true, image_url: true },
      orderBy: [{ display_order: "asc" }, { scene_id: "asc" }],
    }),
    prisma.evidence_items.findMany({
      where: { case_id: caseId, origin_type: "police", media_type: { in: ["image", "document", "video", "object", "digital"] }, file_url: { not: null } },
      select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true },
      orderBy: [{ code: "asc" }, { evidence_id: "asc" }],
    }),
    prisma.social_posts.findMany({
      where: { case_id: caseId, image_url: { not: null } },
      select: { post_id: true, code: true, platform: true, caption: true, image_url: true },
      orderBy: { post_id: "asc" },
    }),
    prisma.image_regions.findMany({ where: { case_id: caseId }, select: regionSelect, orderBy: { region_id: "asc" } }),
    prisma.comparison_rules.findMany({
      where: { case_id: caseId },
      select: { rule_id: true, region_a_id: true, region_b_id: true, min_similarity: true, result_clue_id: true },
      orderBy: { rule_id: "asc" },
    }),
  ]);

  const sources = [
    ...scenes.map((s) => ({
      kind: "scene" as const,
      id: s.scene_id.toString(),
      code: null as string | null,
      title: s.title,
      media_type: "image",
      image_url: toPublicUrl(s.image_url),
      regions: regions.filter((r) => r.scene_id === s.scene_id).map(regionDto),
    })),
    ...files
      .filter((f) => f.media_type === "video" || IMAGE_FILE.test(f.file_url ?? ""))
      .map((f) => ({
        kind: "evidence" as const,
        id: f.evidence_id.toString(),
        code: f.code,
        title: f.title,
        media_type: f.media_type === "video" ? "video" : "image",
        image_url: f.media_type === "video" ? null : toPublicUrl(f.file_url),
        regions: regions.filter((r) => r.evidence_id === f.evidence_id).map(regionDto),
      })),
    ...posts.map((p) => ({
      kind: "post" as const,
      id: p.post_id.toString(),
      code: p.code,
      title: p.caption?.slice(0, 80) || `${p.platform ?? "Social"} post`,
      media_type: "image",
      image_url: toPublicUrl(p.image_url),
      regions: regions.filter((r) => r.post_id === p.post_id).map(regionDto),
    })),
  ];

  return {
    case: {
      case_id: kase.case_id.toString(),
      case_number: kase.case_number,
      title: kase.title,
      publish_status: kase.publish_status,
      read_only: kase.publish_status !== "draft",
    },
    clues: clues.map((c) => ({ clue_id: c.clue_id.toString(), code: c.code, title: c.title })),
    sources,
    rules: rules.map((r) => ({
      rule_id: r.rule_id.toString(),
      region_a_id: r.region_a_id.toString(),
      region_b_id: r.region_b_id.toString(),
      min_similarity: num(r.min_similarity),
      result_clue_id: r.result_clue_id.toString(),
    })),
  };
}

async function requireClue(db: Db, caseId: bigint, clueId: bigint) {
  const clue = await db.clues.findFirst({ where: { clue_id: clueId, case_id: caseId }, select: { clue_id: true } });
  if (!clue) throw new HttpError(422, "That clue is not part of this case", "CLUE_NOT_IN_CASE");
}

async function resolveSide(db: Db, caseId: bigint, side: SideInput): Promise<bigint> {
  if ("region_id" in side) {
    const region = await db.image_regions.findFirst({ where: { region_id: side.region_id, case_id: caseId }, select: { region_id: true } });
    if (!region) throw new HttpError(422, "That area is not part of this case", "REGION_NOT_IN_CASE");
    return region.region_id;
  }
  const { kind, id } = side.source;
  const owner =
    kind === "scene"
      ? await db.crime_scenes.findFirst({ where: { scene_id: id, case_id: caseId }, select: { scene_id: true } })
      : kind === "post"
        ? await db.social_posts.findFirst({ where: { post_id: id, case_id: caseId }, select: { post_id: true } })
        : await db.evidence_items.findFirst({ where: { evidence_id: id, case_id: caseId, origin_type: "police" }, select: { evidence_id: true } });
  if (!owner) throw new HttpError(422, "That image is not part of this case", "SOURCE_NOT_IN_CASE");
  const created = await db.image_regions.create({
    data: {
      case_id: caseId,
      scene_id: kind === "scene" ? id : null,
      evidence_id: kind === "evidence" ? id : null,
      post_id: kind === "post" ? id : null,
      region_type: "object",
      ...side.box,
      observed_details: side.title ? `${side.title.replace(/\.+$/, "")}.` : null,
      min_overlap: Math.round(side.min_overlap * 100) / 100,
    },
    select: { region_id: true },
  });
  return created.region_id;
}

export async function createRule(caseId: bigint, input: CreateRuleInput) {
  return prisma.$transaction(async (tx) => {
    requireDraft(await requireCase(tx, caseId));
    await requireClue(tx, caseId, input.result_clue_id);
    const a = await resolveSide(tx, caseId, input.a);
    const b = await resolveSide(tx, caseId, input.b);
    if (a === b) throw new HttpError(422, "Pick two different areas", "SAME_REGION");
    const dup = await tx.comparison_rules.findFirst({
      where: {
        case_id: caseId,
        OR: [
          { region_a_id: a, region_b_id: b },
          { region_a_id: b, region_b_id: a },
        ],
      },
      select: { rule_id: true },
    });
    if (dup) throw new HttpError(409, "These two areas are already a pair", "RULE_EXISTS");
    const rule = await tx.comparison_rules.create({
      data: { case_id: caseId, region_a_id: a, region_b_id: b, min_similarity: input.min_similarity, result_clue_id: input.result_clue_id },
      select: { rule_id: true },
    });
    return { rule_id: rule.rule_id.toString() };
  });
}

async function ruleCase(db: Db, ruleId: bigint) {
  const rule = await db.comparison_rules.findUnique({ where: { rule_id: ruleId }, select: { rule_id: true, case_id: true } });
  if (!rule) throw new HttpError(404, "Pair not found", "RULE_NOT_FOUND");
  requireDraft(await requireCase(db, rule.case_id));
  return rule.case_id;
}

export async function updateRule(ruleId: bigint, input: UpdateRuleInput) {
  return prisma.$transaction(async (tx) => {
    const caseId = await ruleCase(tx, ruleId);
    if (input.result_clue_id !== undefined) await requireClue(tx, caseId, input.result_clue_id);
    await tx.comparison_rules.update({
      where: { rule_id: ruleId },
      data: {
        ...(input.min_similarity !== undefined ? { min_similarity: input.min_similarity } : {}),
        ...(input.result_clue_id !== undefined ? { result_clue_id: input.result_clue_id } : {}),
      },
    });
    return { rule_id: ruleId.toString() };
  });
}

export async function deleteRule(ruleId: bigint) {
  return prisma.$transaction(async (tx) => {
    await ruleCase(tx, ruleId);
    await tx.comparison_rules.delete({ where: { rule_id: ruleId } });
    return { deleted: true };
  });
}
