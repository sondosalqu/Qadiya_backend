import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";
import { withDraftCase, type Tx } from "./draft-guard.service.js";
import { checkVersion, readIfMatch, versionOf } from "./draft-version.service.js";
import { MATCH } from "../importer/suggest.js";
import { isPictureFile } from "./ocr.service.js";
import { toPublicUrl } from "./storage.service.js";
import type { ClueInput, ComparisonInput, NewRegionInput } from "../validators/comparison-rules.validator.js";

/* =====================================================================
   The Lab comparisons of a case (admin only): which two regions prove something when the player
   compares them, and the clue the result gives. What that clue reveals is an unlock rule like any
   other (Game Rules); here it is only shown, so the admin sees what a comparison leads to.

   The regions are drawn in the region editor (admin-regions.service), or here while the pair is made
   (the region and the pair are saved in one transaction). lab.service reads the rules:
   the player's two selections must cover the two regions (min_overlap of each), and then
     - two different sources: the similarity must reach min_similarity;
     - two moments of the same video: something must have changed inside region B.
   No player route reads anything from here.

   Writes run in withDraftCase, and changing or deleting needs the version the admin saw.
   ===================================================================== */

const regionSelect = {
  region_id: true, region_type: true, x: true, y: true, w: true, h: true, observed_details: true, min_overlap: true, clue_id: true,
  crime_scenes: { select: { scene_id: true, code: true, title: true, image_url: true } },
  evidence_items: {
    select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true, origin_type: true } },
  social_posts: { select: { post_id: true, code: true, image_url: true, persons: { select: { full_name: true } } } },
} as const;

export const CONTAINER_CODE = /^(DEV|DOC|BOOK|CCTV|TV|CAM)-/;

async function loadRegions(db: Tx, caseId: bigint) {
  const rows = await db.image_regions.findMany({ where: { case_id: caseId }, orderBy: { region_id: "asc" }, select: regionSelect });
  return rows.map((r) => {
    const e = r.evidence_items;
    const source = r.crime_scenes
      ? { kind: "scene" as const, id: String(r.crime_scenes.scene_id), code: r.crime_scenes.code, title: r.crime_scenes.title,
          media: "image" as const, file: r.crime_scenes.image_url }
      : e
        ? { kind: "evidence" as const, id: String(e.evidence_id), code: e.code, title: e.title,
            media: e.media_type === "video" ? ("video" as const) : ("image" as const), file: e.file_url }
        : { kind: "post" as const, id: String(r.social_posts!.post_id), code: r.social_posts!.code,
            title: `Post by ${r.social_posts!.persons.full_name}`, media: "image" as const, file: r.social_posts!.image_url };
    return {
      region_id: String(r.region_id),
      region_type: r.region_type,
      label: (r.observed_details ?? "").split(". ")[0].replace(/\.$/, ""),
      x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h),
      min_overlap: Number(r.min_overlap),
      clue_id: r.clue_id === null ? null : String(r.clue_id),
      source: {
        kind: source.kind, id: source.id, code: source.code, title: source.title, media: source.media,
        image_url: source.media === "video" ? null : toPublicUrl(source.file),
        // what the Lab can put on its table (lab.service): a video, or a picture file
        comparable: source.media === "video" ? !!source.file : isPictureFile(source.file),
      },
    };
  });
}
type Region = Awaited<ReturnType<typeof loadRegions>>[number];

/** every picture and video of the case the Lab can compare, also those without a region: a new region can be drawn on them */
async function loadSources(db: Tx, caseId: bigint) {
  const [scenes, files, posts] = await Promise.all([
    db.crime_scenes.findMany({ where: { case_id: caseId }, orderBy: [{ display_order: "asc" }, { scene_id: "asc" }], select: { scene_id: true, code: true, title: true, image_url: true } }),
    db.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police", file_url: { not: null } }, orderBy: [{ code: "asc" }, { evidence_id: "asc" }],
      select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true } }),
    db.social_posts.findMany({ where: { case_id: caseId, image_url: { not: null } }, orderBy: { post_id: "asc" }, select: { post_id: true, code: true, image_url: true, persons: { select: { full_name: true } } } }),
  ]);
  const all = [
    ...scenes.map((s) => ({ kind: "scene" as const, id: String(s.scene_id), code: s.code, title: s.title, media: "image" as "image" | "video", file: s.image_url })),
    ...files.map((e) => ({ kind: "evidence" as const, id: String(e.evidence_id), code: e.code, title: e.title, media: (e.media_type === "video" ? "video" : "image") as "image" | "video", file: e.file_url })),
    ...posts.map((p) => ({ kind: "post" as const, id: String(p.post_id), code: p.code, title: `Post by ${p.persons.full_name}`, media: "image" as "image" | "video", file: p.image_url })),
  ];
  return all.filter((s) => (s.media === "video" ? !!s.file : isPictureFile(s.file)))
    .map(({ file, ...s }) => ({ ...s, image_url: s.media === "video" ? null : toPublicUrl(file) }));
}

/** the Lab's own choice (lab.service): two moments of one video are checked for changes, anything else for likeness */
export const modeOf = (a: Region, b: Region): "match" | "change" =>
  a.source.kind === "evidence" && b.source.kind === "evidence" && a.source.media === "video" && a.source.id === b.source.id ? "change" : "match";

/** things that work but surprise a player: shown next to the pair, they block nothing */
function hintsOf(a: Region, b: Region): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of [a, b]) {
    if (r.w * r.h < r.min_overlap)
      out.push(`"${r.label || r.source.title}" is small: comparing the whole picture will not count, the player has to draw a box around it.`);
    if (r.source.kind === "scene" && !seen.has(r.source.id))
      out.push(`${r.source.title} is a crime scene: the player has to save that spot as a finding before it can be compared.`);
    seen.add(r.source.id);
  }
  if (modeOf(a, b) === "change") out.push("Before and after of one video: what counts is a change inside region B.");
  return out;
}

const ruleSelect = { rule_id: true, region_a_id: true, region_b_id: true, min_similarity: true, result_clue_id: true } as const;
type RuleRow = { rule_id: bigint; region_a_id: bigint; region_b_id: bigint; min_similarity: unknown; result_clue_id: bigint };

const ruleVersion = (r: RuleRow) => versionOf("comparison_rule:v1", {
  rule_id: String(r.rule_id), region_a_id: String(r.region_a_id), region_b_id: String(r.region_b_id),
  min_similarity: Number(r.min_similarity), result_clue_id: String(r.result_clue_id),
});

/** what finding each clue leads to: the items its unlock rules reveal, and whether the solution needs it */
async function cluesOf(db: Tx, caseId: bigint) {
  const rows = await db.clues.findMany({
    where: { case_id: caseId }, orderBy: { code: "asc" },
    select: {
      clue_id: true, code: true, title: true, evidence_id: true,
      evidence_items: { select: { code: true, title: true } },
      solution_clues: { select: { importance: true } },
      character_knowledge: { where: { disclosure: "on_confront" }, select: { knowledge_id: true } },
      unlock_rules: {
        orderBy: { rule_id: "asc" },
        select: {
          trigger_type: true,
          persons_unlock_rules_unlock_person_idTopersons: { select: { code: true, full_name: true } },
          evidence_items: { select: { code: true, title: true } },
          statements: { select: { title: true } },
          police_reports: { select: { title: true } },
          police_observations: { select: { description: true } },
          social_posts: { select: { code: true } },
          crime_scenes: { select: { title: true } },
          person_connections: { select: { relation_label: true } },
        },
      },
    },
  });
  return rows.map((c) => ({
    clue_id: String(c.clue_id),
    code: c.code,
    title: c.title,
    container: CONTAINER_CODE.test(c.code),
    evidence: c.evidence_items ? { evidence_id: String(c.evidence_id), code: c.evidence_items.code, title: c.evidence_items.title } : null,
    critical: c.solution_clues.some((s) => s.importance === "critical"),
    in_solution: c.solution_clues.length > 0,
    reveals: c.unlock_rules.map((r) => {
      const p = r.persons_unlock_rules_unlock_person_idTopersons, e = r.evidence_items;
      const what = p ? `person ${p.code ?? ""} ${p.full_name}` : e ? `evidence ${e.code ?? ""} ${e.title}`
        : r.statements ? `statement ${r.statements.title ?? ""}` : r.police_reports ? `report ${r.police_reports.title}`
        : r.police_observations ? `observation ${r.police_observations.description.slice(0, 60)}`
        : r.social_posts ? `post ${r.social_posts.code ?? ""}` : r.crime_scenes ? `scene ${r.crime_scenes.title}`
        : `connection ${r.person_connections?.relation_label ?? ""}`;
      return { when: r.trigger_type as "clue_found" | "confront", what: what.replace(/\s+/g, " ").trim() };
    }),
    confronts: c.character_knowledge.length,
  }));
}
type Clue = Awaited<ReturnType<typeof cluesOf>>[number];

/** a result that leads nowhere: not in the solution, reveals nothing, confronts nobody */
const leadsNowhere = (c: Clue) => !c.in_solution && !c.reveals.length && !c.confronts;

function ruleDto(r: RuleRow, regions: Region[], clues: Clue[]) {
  const a = regions.find((x) => x.region_id === String(r.region_a_id))!;
  const b = regions.find((x) => x.region_id === String(r.region_b_id))!;
  const clue = clues.find((c) => c.clue_id === String(r.result_clue_id))!;
  const hints = hintsOf(a, b);
  if (leadsNowhere(clue)) hints.push(`${clue.code} reveals nothing yet and is not in the solution: add an unlock rule for it in Game Rules.`);
  return {
    rule_id: String(r.rule_id), region_a: a, region_b: b, mode: modeOf(a, b),
    min_similarity: Number(r.min_similarity), result_clue: clue, hints, version: ruleVersion(r),
  };
}

/** Two exhibits that the case file says match, and no pair gives their clue yet. The importer names the clue of such a
    sentence after its exhibits ("CL-E06-POST01", ground-truth.ts), so the draft still knows them. Only a proposal: where
    on the two pictures is not in any Word file, the admin draws it. */
async function suggestionsOf(db: Tx, caseId: bigint, clues: Clue[], regions: Region[], used: Set<string>) {
  const [evidence, posts] = await Promise.all([
    db.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police" }, select: { evidence_id: true, code: true, title: true } }),
    db.social_posts.findMany({ where: { case_id: caseId }, select: { post_id: true, code: true, persons: { select: { full_name: true } } } }),
  ]);
  const plain = (code: string) => code.replace(/-/g, "");
  const exhibit = new Map<string, { kind: "evidence" | "post"; id: string; code: string; title: string }>([
    ...evidence.filter((e) => e.code).map((e) => [plain(e.code!), { kind: "evidence", id: String(e.evidence_id), code: e.code!, title: e.title }] as const),
    ...posts.filter((p) => p.code).map((p) => [plain(p.code!), { kind: "post", id: String(p.post_id), code: p.code!, title: `Post by ${p.persons.full_name}` }] as const),
  ]);
  return clues.flatMap((c) => {
    const [a, b, ...more] = c.code.replace(/^CL-/, "").split("-").map((k) => exhibit.get(k));
    if (used.has(c.clue_id) || !a || !b || more.length || !(MATCH.test(c.title) || c.title.endsWith("…"))) return [];
    const count = (x: { kind: string; id: string }) => regions.filter((r) => r.source.kind === x.kind && r.source.id === x.id).length;
    return [{ clue: { clue_id: c.clue_id, code: c.code, title: c.title }, a, b, regions: [count(a), count(b)] }];
  });
}

/** one snapshot of the pairs and everything a new one can use */
export async function getComparisons(caseId: bigint) {
  return prisma.$transaction(async (tx) => {
    const c = await tx.cases.findUnique({ where: { case_id: caseId }, select: { case_id: true, publish_status: true } });
    if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
    const regions = await loadRegions(tx, caseId);
    const clues = await cluesOf(tx, caseId);
    const rules = await tx.comparison_rules.findMany({ where: { case_id: caseId }, orderBy: { rule_id: "asc" }, select: ruleSelect });
    const evidence = await tx.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police" }, orderBy: { code: "asc" },
      select: { evidence_id: true, code: true, title: true } });
    return {
      case: { case_id: String(c.case_id), publish_status: c.publish_status, editable: c.publish_status === "draft" },
      rules: rules.map((r) => ruleDto(r, regions, clues)),
      suggestions: await suggestionsOf(tx, caseId, clues, regions, new Set(rules.map((r) => String(r.result_clue_id)))),
      options: {
        regions, clues, sources: await loadSources(tx, caseId),
        evidence: evidence.map((e) => ({ evidence_id: String(e.evidence_id), code: e.code, title: e.title })),
      },
    };
  }, { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 });
}

/** the id of a region of the pair; a region drawn with the pair is saved first */
async function savedRegion(tx: Tx, caseId: bigint, region: bigint | NewRegionInput): Promise<bigint> {
  if (typeof region === "bigint") return region;
  const { kind, id, title, ...box } = region;
  if (!(await loadSources(tx, caseId)).some((s) => s.kind === kind && s.id === String(id)))
    throw new HttpError(422, "That picture is not one the Lab can compare in this case", "SOURCE_NOT_IN_CASE");
  const name = title.replace(/\.+$/, "");
  const row = await tx.image_regions.create({
    data: { case_id: caseId, [`${kind}_id`]: id, region_type: "object", ...box, observed_details: name ? `${name}.` : null } as Prisma.image_regionsUncheckedCreateInput,
    select: { region_id: true },
  });
  return row.region_id;
}

type SavedInput = ComparisonInput & { region_a_id: bigint; region_b_id: bigint };
const withSavedRegions = async (tx: Tx, caseId: bigint, input: ComparisonInput): Promise<SavedInput> => ({
  ...input, region_a_id: await savedRegion(tx, caseId, input.region_a_id), region_b_id: await savedRegion(tx, caseId, input.region_b_id),
});

async function checkInput(tx: Tx, caseId: bigint, input: SavedInput, ruleId: bigint | null) {
  const regions = await loadRegions(tx, caseId);
  const clues = await cluesOf(tx, caseId);
  for (const [name, regionId] of [["A", input.region_a_id], ["B", input.region_b_id]] as const) {
    const r = regions.find((x) => x.region_id === String(regionId));
    if (!r) throw new HttpError(422, `Region ${name} is not a region of this case`, "REGION_NOT_IN_CASE");
    if (!r.source.comparable)
      throw new HttpError(422, `${r.source.title} has no picture or video yet, so the Lab cannot compare it`, "REGION_NOT_COMPARABLE");
  }
  const clue = clues.find((c) => c.clue_id === String(input.result_clue_id));
  if (!clue) throw new HttpError(422, "The result is not a clue of this case", "CLUE_NOT_IN_CASE");
  if (clue.container)
    throw new HttpError(422, `${clue.code} is opened on a scene; a comparison cannot open it`, "CLUE_IS_CONTAINER");

  // the Lab stops at the first pair that fits: a second result for the same two regions would never be given
  const [a, b] = [input.region_a_id, input.region_b_id];
  const same = await tx.comparison_rules.findFirst({
    where: { case_id: caseId, OR: [{ region_a_id: a, region_b_id: b }, { region_a_id: b, region_b_id: a }],
             ...(ruleId !== null ? { NOT: { rule_id: ruleId } } : {}) },
    select: { rule_id: true },
  });
  if (same) throw new HttpError(409, "These two regions are already compared by another pair", "COMPARISON_EXISTS", { rule_id: String(same.rule_id) });
  return { regions, clues };
}

export async function createComparison(caseId: bigint, body: ComparisonInput) {
  return withDraftCase(caseId, async (tx) => {
    const input = await withSavedRegions(tx, caseId, body);
    const { regions, clues } = await checkInput(tx, caseId, input, null);
    return ruleDto(await tx.comparison_rules.create({ data: { case_id: caseId, ...input }, select: ruleSelect }), regions, clues);
  }, "Lab comparisons");
}

async function checkRule(tx: Tx, caseId: bigint, ruleId: bigint, ifMatch: string | undefined) {
  readIfMatch(ifMatch);
  const r = await tx.comparison_rules.findFirst({ where: { rule_id: ruleId, case_id: caseId }, select: ruleSelect });
  if (!r) throw new HttpError(404, "No such comparison in this case", "COMPARISON_NOT_FOUND");
  await checkVersion(ifMatch, ruleVersion(r), "This comparison",
    async () => ({ rule: ruleDto(r, await loadRegions(tx, caseId), await cluesOf(tx, caseId)) }));
}

export async function updateComparison(caseId: bigint, ruleId: bigint, body: ComparisonInput, ifMatch: string | undefined) {
  return withDraftCase(caseId, async (tx) => {
    await checkRule(tx, caseId, ruleId, ifMatch);
    const input = await withSavedRegions(tx, caseId, body);
    const { regions, clues } = await checkInput(tx, caseId, input, ruleId);
    return ruleDto(await tx.comparison_rules.update({ where: { rule_id: ruleId }, data: input, select: ruleSelect }), regions, clues);
  }, "Lab comparisons");
}

export async function deleteComparison(caseId: bigint, ruleId: bigint, ifMatch: string | undefined) {
  await withDraftCase(caseId, async (tx) => {
    await checkRule(tx, caseId, ruleId, ifMatch);
    await tx.comparison_rules.delete({ where: { rule_id: ruleId } });
  }, "Lab comparisons");
}

// ---------- clues the admin adds (what a comparison proves is often in no list of the story file) ----------
const ADDED = /^CL-X\d+$/;

export async function createClue(caseId: bigint, input: ClueInput) {
  return withDraftCase(caseId, async (tx) => {
    if (input.evidence_id !== null) {
      const e = await tx.evidence_items.findFirst({ where: { evidence_id: input.evidence_id, case_id: caseId, origin_type: "police" }, select: { evidence_id: true } });
      if (!e) throw new HttpError(422, "The evidence is not part of this case", "EVIDENCE_NOT_IN_CASE");
    }
    const codes = await tx.clues.findMany({ where: { case_id: caseId, code: { startsWith: "CL-X" } }, select: { code: true } });
    const last = Math.max(0, ...codes.filter((c) => ADDED.test(c.code)).map((c) => Number(c.code.slice(4))));
    const row = await tx.clues.create({
      data: { case_id: caseId, code: `CL-X${String(last + 1).padStart(2, "0")}`, title: input.title, description: input.description, evidence_id: input.evidence_id },
      select: { clue_id: true },
    });
    return (await cluesOf(tx, caseId)).find((c) => c.clue_id === String(row.clue_id))!;
  }, "Clues");
}

/** only a clue the admin added, and only while nothing uses it (deleting a clue deletes its rules) */
export async function deleteClue(caseId: bigint, clueId: bigint) {
  await withDraftCase(caseId, async (tx) => {
    const c = await tx.clues.findFirst({
      where: { clue_id: clueId, case_id: caseId },
      select: { code: true, _count: { select: { unlock_rules: true, comparison_rules: true, image_regions: true, character_knowledge: true, solution_clues: true } } },
    });
    if (!c) throw new HttpError(404, "No such clue in this case", "CLUE_NOT_FOUND");
    if (!ADDED.test(c.code)) throw new HttpError(409, `${c.code} came with the case file and stays in it`, "CLUE_FROM_CASE_FILE");
    if (Object.values(c._count).some(Boolean)) throw new HttpError(409, `${c.code} is still used`, "CLUE_IN_USE", { used: c._count });
    await tx.clues.delete({ where: { clue_id: clueId } });
  }, "Clues");
}
