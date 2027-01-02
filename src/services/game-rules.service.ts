import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { withDraftCase, type Tx } from "./draft-guard.service.js";
import { checkVersion, readIfMatch, versionOf } from "./draft-version.service.js";
import type { PointsInput, RuleInput, TargetKind } from "../validators/game-rules.validator.js";

/* =====================================================================
   Game Rules of a case (admin only): its Investigation Points and its unlock rules.

   Everything here is read by the admin routes only (requireRole("admin")). No player route
   reads unlock_rules or the rules' messages; a player sees an item only once a rule fired for
   him (player-access.service), and a rule's notify_message only at that moment (scene.service).

   Every change runs in withDraftCase: the case row is locked and must be a draft, in the same
   transaction as the write. A published or archived case answers 409 (and v4.9 refuses it in
   the database as well, for a write that would not come through here).

   The points have one version and every rule has its own (draft-version.service): changing or deleting
   needs the version the admin saw. Adding a rule needs none: it writes over nothing, and a rule that
   exists already is refused under the same lock (RULE_EXISTS).
   ===================================================================== */

type Db = Tx | typeof prisma;

const TARGET_COLUMN: Record<TargetKind, "unlock_person_id" | "unlock_evidence_id" | "unlock_statement_id" | "unlock_report_id"
  | "unlock_observation_id" | "unlock_post_id" | "unlock_scene_id" | "unlock_connection_id"> = {
  person: "unlock_person_id", evidence: "unlock_evidence_id", statement: "unlock_statement_id", report: "unlock_report_id",
  observation: "unlock_observation_id", post: "unlock_post_id", scene: "unlock_scene_id", connection: "unlock_connection_id",
};
const KINDS = Object.keys(TARGET_COLUMN) as TargetKind[];

export interface Item { kind: TargetKind; id: string; code: string | null; label: string; hidden: boolean }
interface Person { person_id: string; code: string | null; full_name: string; hidden: boolean; interrogable: boolean }
interface Clue { clue_id: string; code: string; title: string }

/** what the case has: its clues, its people, and every item a rule can reveal */
async function catalog(db: Db, caseId: bigint) {
  const [clues, persons, evidence, statements, reports, observations, posts, scenes, connections] = await Promise.all([
    db.clues.findMany({ where: { case_id: caseId }, orderBy: { code: "asc" }, select: { clue_id: true, code: true, title: true } }),
    db.persons.findMany({ where: { case_id: caseId }, orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
      select: { person_id: true, code: true, full_name: true, is_hidden_initially: true, is_interrogable: true } }),
    db.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police" }, orderBy: [{ code: "asc" }],
      select: { evidence_id: true, code: true, title: true, is_hidden_initially: true } }),
    db.statements.findMany({ where: { case_id: caseId }, orderBy: [{ display_order: "asc" }, { statement_id: "asc" }],
      select: { statement_id: true, title: true, is_hidden_initially: true, persons: { select: { full_name: true } } } }),
    db.police_reports.findMany({ where: { case_id: caseId }, orderBy: { report_id: "asc" }, select: { report_id: true, title: true, is_hidden_initially: true } }),
    db.police_observations.findMany({ where: { case_id: caseId }, orderBy: { observation_id: "asc" },
      select: { observation_id: true, location: true, description: true, is_hidden_initially: true } }),
    db.social_posts.findMany({ where: { case_id: caseId }, orderBy: { post_id: "asc" },
      select: { post_id: true, code: true, is_hidden_initially: true, persons: { select: { full_name: true } } } }),
    db.crime_scenes.findMany({ where: { case_id: caseId }, orderBy: [{ display_order: "asc" }, { scene_id: "asc" }],
      select: { scene_id: true, code: true, title: true, is_hidden_initially: true } }),
    db.person_connections.findMany({ where: { case_id: caseId }, orderBy: { connection_id: "asc" },
      select: { connection_id: true, relation_label: true, is_hidden_initially: true,
                persons_person_connections_person_a_idTopersons: { select: { full_name: true } },
                persons_person_connections_person_b_idTopersons: { select: { full_name: true } } } }),
  ]);
  const items: Item[] = [
    ...persons.map((p) => ({ kind: "person" as const, id: String(p.person_id), code: p.code, label: p.full_name, hidden: p.is_hidden_initially })),
    ...evidence.map((e) => ({ kind: "evidence" as const, id: String(e.evidence_id), code: e.code, label: e.title, hidden: e.is_hidden_initially })),
    ...statements.map((s, i) => ({ kind: "statement" as const, id: String(s.statement_id), code: null,
      label: s.title ?? `Statement ${i + 1} of ${s.persons.full_name}`, hidden: s.is_hidden_initially })),
    ...reports.map((r) => ({ kind: "report" as const, id: String(r.report_id), code: null, label: r.title, hidden: r.is_hidden_initially })),
    ...observations.map((o) => ({ kind: "observation" as const, id: String(o.observation_id), code: null,
      label: (o.location ? `${o.location}: ${o.description}` : o.description).slice(0, 80), hidden: o.is_hidden_initially })),
    ...posts.map((p) => ({ kind: "post" as const, id: String(p.post_id), code: p.code, label: `Post by ${p.persons.full_name}`, hidden: p.is_hidden_initially })),
    ...scenes.map((s) => ({ kind: "scene" as const, id: String(s.scene_id), code: s.code, label: s.title, hidden: s.is_hidden_initially })),
    ...connections.map((c) => ({ kind: "connection" as const, id: String(c.connection_id), code: null,
      label: `${c.persons_person_connections_person_a_idTopersons.full_name} — ${c.persons_person_connections_person_b_idTopersons.full_name}: ${c.relation_label}`,
      hidden: c.is_hidden_initially })),
  ];
  return {
    clues: clues.map((c): Clue => ({ clue_id: String(c.clue_id), code: c.code, title: c.title })),
    persons: persons.map((p): Person => ({ person_id: String(p.person_id), code: p.code, full_name: p.full_name,
      hidden: p.is_hidden_initially, interrogable: p.is_interrogable })),
    items,
  };
}

const ruleSelect = {
  rule_id: true, trigger_type: true, trigger_clue_id: true, trigger_person_id: true, notify_message: true,
  unlock_person_id: true, unlock_evidence_id: true, unlock_statement_id: true, unlock_report_id: true,
  unlock_observation_id: true, unlock_post_id: true, unlock_scene_id: true, unlock_connection_id: true,
} as const;
type RuleRow = { rule_id: bigint; trigger_type: string; trigger_clue_id: bigint; trigger_person_id: bigint | null; notify_message: string | null }
  & Record<(typeof TARGET_COLUMN)[TargetKind], bigint | null>;

function targetOf(r: RuleRow): { kind: TargetKind; id: string } {
  const kind = KINDS.find((k) => r[TARGET_COLUMN[k]] !== null)!;         // exactly one (CHECK in the schema)
  return { kind, id: String(r[TARGET_COLUMN[kind]]) };
}

/** every column of the rule as it is saved */
const ruleVersion = (r: RuleRow) => versionOf("unlock_rule:v1", {
  rule_id: String(r.rule_id), trigger_type: r.trigger_type, trigger_clue_id: String(r.trigger_clue_id),
  trigger_person_id: r.trigger_person_id === null ? null : String(r.trigger_person_id), notify_message: r.notify_message,
  ...Object.fromEntries(KINDS.map((k) => [TARGET_COLUMN[k], r[TARGET_COLUMN[k]] === null ? null : String(r[TARGET_COLUMN[k]])])),
});

function ruleDto(r: RuleRow, cat: Awaited<ReturnType<typeof catalog>>) {
  const t = targetOf(r);
  const clue = cat.clues.find((c) => c.clue_id === String(r.trigger_clue_id));
  const person = r.trigger_person_id === null ? null : cat.persons.find((p) => p.person_id === String(r.trigger_person_id));
  const item = cat.items.find((i) => i.kind === t.kind && i.id === t.id);
  return {
    rule_id: String(r.rule_id),
    trigger_type: r.trigger_type as "clue_found" | "confront",
    trigger_clue: clue ? { clue_id: clue.clue_id, code: clue.code, title: clue.title } : null,
    trigger_person: person ? { person_id: person.person_id, code: person.code, full_name: person.full_name } : null,
    target: item ?? { ...t, code: null, label: "—", hidden: true },
    notify_message: r.notify_message,
    version: ruleVersion(r),
  };
}

const POINTS = { initial_points: true, cost_start_interview: true, cost_confront: true, cost_visual_comparison: true, cost_advanced_enhance: true } as const;
type PointsRow = Record<keyof typeof POINTS, number>;
const pointsDto = (c: PointsRow): PointsRow => ({ initial_points: c.initial_points, cost_start_interview: c.cost_start_interview,
  cost_confront: c.cost_confront, cost_visual_comparison: c.cost_visual_comparison, cost_advanced_enhance: c.cost_advanced_enhance });
const pointsWithVersion = (c: PointsRow) => ({ points: pointsDto(c), points_version: versionOf("points:v1", pointsDto(c)) });

// ---------- read ----------
// one snapshot: a version is always the version of exactly what is sent with it
export async function getGameRules(caseId: bigint) {
  return prisma.$transaction((tx) => readGameRules(tx, caseId), { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 });
}

async function readGameRules(tx: Tx, caseId: bigint) {
  const c = await tx.cases.findUnique({
    where: { case_id: caseId },
    select: { case_id: true, case_number: true, title: true, publish_status: true, ...POINTS },
  });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  const [cat, rules] = await Promise.all([
    catalog(tx, caseId),
    tx.unlock_rules.findMany({ where: { case_id: caseId }, orderBy: { rule_id: "asc" }, select: ruleSelect }),
  ]);
  const revealed = new Set(rules.map((r) => { const t = targetOf(r); return `${t.kind}:${t.id}`; }));
  return {
    case: { case_id: String(c.case_id), case_number: c.case_number, title: c.title, publish_status: c.publish_status,
            editable: c.publish_status === "draft" },
    ...pointsWithVersion(c),
    rules: rules.map((r) => ruleDto(r, cat)),
    options: { clues: cat.clues, persons: cat.persons, targets: cat.items.filter((i) => i.hidden) },
    // for the admin's overview only (the publish checks are unchanged): hidden items no rule reveals yet
    unrevealed: cat.items.filter((i) => i.hidden && !revealed.has(`${i.kind}:${i.id}`)),
  };
}

// ---------- points ----------
export async function updatePoints(caseId: bigint, input: PointsInput, ifMatch: string | undefined) {
  return withDraftCase(caseId, async (tx) => {
    const now = pointsWithVersion(await tx.cases.findUniqueOrThrow({ where: { case_id: caseId }, select: POINTS }));
    await checkVersion(ifMatch, now.points_version, "Investigation Points", () => now);
    return pointsWithVersion(await tx.cases.update({ where: { case_id: caseId }, data: { ...input, updated_at: new Date() }, select: POINTS }));
  }, "Investigation Points");
}

// ---------- unlock rules ----------
const STOP = new Set(["al", "el", "abu", "bin", "ibn", "bint", "the", "and", "of", "mr", "mrs", "ms", "dr"]);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, term: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${escape(term)}($|[^\\p{L}\\p{N}])`, "iu").test(text);

/** the words of a hidden item that must not appear in a message shown before it is revealed */
function termsOf(i: Item): string[] {
  const t: string[] = [];
  if (i.code && i.code.length >= 3) t.push(i.code);
  if (i.kind === "person") {
    t.push(i.label);
    for (const part of i.label.split(/[\s\-']+/)) if (part.length >= 3 && !STOP.has(part.toLowerCase())) t.push(part);
  } else if (["evidence", "report", "scene", "statement"].includes(i.kind) && i.label.length >= 4) {
    t.push(i.label);
  }
  return t;
}

/** A rule's message is shown when the rule fires: it may name what the rule reveals, never
    another hidden item (a person, an exhibit, a report …) the player has not found yet. */
function checkMessage(message: string | null, target: Item, items: Item[]) {
  if (!message) return;
  const leaks = items
    .filter((i) => i.hidden && !(i.kind === target.kind && i.id === target.id))
    .filter((i) => termsOf(i).some((term) => mentions(message, term)));
  if (leaks.length)
    throw new HttpError(422, "The message names something the player has not found yet", "NOTIFY_REVEALS_HIDDEN",
      { leaks: leaks.map((i) => ({ kind: i.kind, id: i.id, code: i.code, label: i.label })) });
}

async function ruleData(tx: Tx, caseId: bigint, input: RuleInput, ruleId: bigint | null) {
  const cat = await catalog(tx, caseId);
  if (!cat.clues.some((c) => c.clue_id === String(input.trigger_clue_id)))
    throw new HttpError(422, "The clue is not a clue of this case", "CLUE_NOT_IN_CASE");

  let person: Person | undefined;
  if (input.trigger_type === "confront") {
    person = cat.persons.find((p) => p.person_id === String(input.trigger_person_id));
    if (!person) throw new HttpError(422, "The confronted person is not a person of this case", "PERSON_NOT_IN_CASE");
    if (!person.interrogable) throw new HttpError(422, `${person.full_name} cannot be interviewed, so cannot be confronted`, "PERSON_NOT_INTERROGABLE");
  }

  const target = cat.items.find((i) => i.kind === input.target.kind && i.id === String(input.target.id));
  if (!target) throw new HttpError(422, `The ${input.target.kind} to reveal is not part of this case`, "TARGET_NOT_IN_CASE");
  if (!target.hidden)
    throw new HttpError(422, `${target.label} is visible from the start (Part A): there is nothing to reveal`, "TARGET_NOT_HIDDEN");
  if (person && target.kind === "person" && target.id === person.person_id)
    throw new HttpError(422, "A person cannot be revealed by confronting that same person", "RULE_CIRCULAR");

  checkMessage(input.notify_message, target, cat.items);

  const column = TARGET_COLUMN[input.target.kind];
  const same = await tx.unlock_rules.findFirst({
    where: { case_id: caseId, trigger_type: input.trigger_type, trigger_clue_id: input.trigger_clue_id,
             trigger_person_id: input.trigger_person_id, [column]: input.target.id,
             ...(ruleId !== null ? { NOT: { rule_id: ruleId } } : {}) },
    select: { rule_id: true },
  });
  if (same) throw new HttpError(409, "The same rule already exists", "RULE_EXISTS", { rule_id: String(same.rule_id) });

  const targets = Object.fromEntries(KINDS.map((k) => [TARGET_COLUMN[k], k === input.target.kind ? input.target.id : null]));
  return {
    cat,
    data: { trigger_type: input.trigger_type, trigger_clue_id: input.trigger_clue_id, trigger_person_id: input.trigger_person_id,
            notify_message: input.notify_message, ...targets } as Record<string, unknown>,
  };
}

export async function createRule(caseId: bigint, input: RuleInput) {
  return withDraftCase(caseId, async (tx) => {
    const { cat, data } = await ruleData(tx, caseId, input, null);
    const row = await tx.unlock_rules.create({ data: { case_id: caseId, ...data } as never, select: ruleSelect });
    return ruleDto(row, cat);
  }, "Unlock rules");
}

/** the rule as it is under the lock, still the one the admin saw (404 when it was deleted) */
async function checkRule(tx: Tx, caseId: bigint, ruleId: bigint, ifMatch: string | undefined) {
  readIfMatch(ifMatch);
  const r = await tx.unlock_rules.findFirst({ where: { rule_id: ruleId, case_id: caseId }, select: ruleSelect });
  if (!r) throw new HttpError(404, "No such rule in this case", "RULE_NOT_FOUND");
  await checkVersion(ifMatch, ruleVersion(r), "This rule", async () => ({ rule: ruleDto(r, await catalog(tx, caseId)) }));
}

export async function updateRule(caseId: bigint, ruleId: bigint, input: RuleInput, ifMatch: string | undefined) {
  return withDraftCase(caseId, async (tx) => {
    await checkRule(tx, caseId, ruleId, ifMatch);
    const { cat, data } = await ruleData(tx, caseId, input, ruleId);
    const row = await tx.unlock_rules.update({ where: { rule_id: ruleId }, data: data as never, select: ruleSelect });
    return ruleDto(row, cat);
  }, "Unlock rules");
}

export async function deleteRule(caseId: bigint, ruleId: bigint, ifMatch: string | undefined) {
  await withDraftCase(caseId, async (tx) => {
    await checkRule(tx, caseId, ruleId, ifMatch);
    await tx.unlock_rules.delete({ where: { rule_id: ruleId } });
  }, "Unlock rules");
}
