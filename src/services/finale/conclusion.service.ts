import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { HttpError } from "../../utils/HttpError.js";
import { fileUrl } from "../case-file.service.js";
import { looksOf } from "../character-look.service.js";
import { notInsideADevice } from "../evidence.service.js";
import { requirePlayerProgress, visibleEvidence, visiblePersons, visibleStatements, type PlayerScope } from "../player-access.service.js";
import type { ConfrontInput, SaveDraftInput } from "../../validators/conclusion.validator.js";
import {
  accusationLine, claimLine, claimsOf, DRAFT_SCENES, eventLine, excerpt, gatheringLines, replyTo, sealLines, spoken, truthLines, verdictLines,
  type Claim, type DraftScene, type Emotion, type Line,
} from "./lines.js";
import { RELATION_LABELS } from "./relations.js";
import { MAX_CONNECTIONS, MAX_FINDINGS, MIN_FINDINGS, scoreConclusion, type PlayerEvent, type Score, type Submission } from "./scoring.js";
import { cluesOfFinding, hasSolution, loadClueFacts, loadSolution, type ClueFacts, type FullSolution } from "./solution.js";
import { speakLine } from "./voice.js";

/* =====================================================================
   FINAL RECKONING: the player's final conclusion (final_conclusions + conclusion_people / _findings / _events).

   - One conclusion per progress_id (token + case in the URL, never the request's). Before the submit it is a
     draft; the parts with no column (scene, chosen board connections, the confrontations) are in
     result_details as { kind: "draft" }. The submit replaces that JSON with { kind: "result" }.
   - Every write locks the player's case_progress row first, as findings and points do. So a save never lands
     after a submit, and of several submits one scores and the others get its saved result.
   - The submit reads the choices, scores them, and writes the scores, the frozen copy and
     case_progress.status in ONE transaction. A retry after a lost answer gets the same result.
   - The database refuses to change the text or the choices after the submit, but it would let result_details
     and the scores change: nothing here writes them once submitted_at is set.
   - Part C is read by submitConclusion only. No answer before the submit says, or depends on, whether a
     choice is right: stage, draft, confront and voice never read solution_*, except hasSolution (yes / no).
   ===================================================================== */

type Db = Prisma.TransactionClient | typeof prisma;
const id = (v: bigint) => v.toString();
const big = (v: string[]) => v.map((x) => BigInt(x));
const TX = { timeout: 30_000, maxWait: 15_000 };
const MAX_CONFRONTATIONS = 40;

interface Confrontation {
  n: number; person_id: string; claim_key: string; claim_text: string;
  finding_id: string; finding_code: string; finding_title: string; reply: string; emotion: Emotion;
}
interface DraftDetails { kind: "draft"; v: 1; scene: DraftScene; connection_ids: string[]; confrontations: Confrontation[] }

const EMPTY: DraftDetails = { kind: "draft", v: 1, scene: "gathering", connection_ids: [], confrontations: [] };
function draftDetails(json: Prisma.JsonValue | null): DraftDetails {
  const d = json as Partial<DraftDetails> | null;
  if (!d || typeof d !== "object" || d.kind !== "draft") return { ...EMPTY };
  return {
    kind: "draft", v: 1, scene: DRAFT_SCENES.includes(d.scene!) ? d.scene! : "gathering",
    connection_ids: d.connection_ids ?? [], confrontations: d.confrontations ?? [],
  };
}
const asJson = (v: unknown) => v as Prisma.InputJsonValue;

/* ------------------------------------------------------------- reading */

const conclusionSelect = {
  conclusion_id: true, reasoning_text: true, submitted_at: true, result_details: true, overall_score: true,
  score_people: true, score_evidence: true, score_timeline: true, score_relationships: true, score_efficiency: true,
  conclusion_people: { select: { person_id: true }, orderBy: { person_id: "asc" } },
  conclusion_findings: { select: { finding_id: true }, orderBy: { finding_id: "asc" } },
  conclusion_events: { select: { event_id: true }, orderBy: { order_index: "asc" } },
} satisfies Prisma.final_conclusionsSelect;
type Row = Prisma.final_conclusionsGetPayload<{ select: typeof conclusionSelect }>;

const readRow = (db: Db, s: PlayerScope) => db.final_conclusions.findUnique({ where: { progress_id: s.progressId }, select: conclusionSelect });

/** one write at a time per player: the same row findings and points lock */
async function lockPlayer(tx: Prisma.TransactionClient, s: PlayerScope) {
  await tx.$queryRaw`SELECT 1 FROM case_progress WHERE progress_id = ${s.progressId} FOR UPDATE`;
}
const alreadySubmitted = () => new HttpError(409, "Your conclusion is sealed and cannot be changed", "CONCLUSION_SUBMITTED");

const LIMITS = { min_findings: MIN_FINDINGS, max_findings: MAX_FINDINGS, max_connections: MAX_CONNECTIONS };

function toDraft(row: Row | null) {
  const d = row?.submitted_at ? EMPTY : draftDetails(row?.result_details ?? null);
  const accused = row?.conclusion_people.map((p) => id(p.person_id)) ?? [];
  return {
    status: row?.submitted_at ? ("submitted" as const) : ("draft" as const),
    submitted_at: row?.submitted_at?.toISOString() ?? null,
    saved: !!row,
    scene: d.scene,
    reasoning_text: row?.reasoning_text ?? "",
    accused_ids: accused,
    finding_ids: row?.conclusion_findings.map((f) => id(f.finding_id)) ?? [],
    event_ids: row?.conclusion_events.map((e) => id(e.event_id)) ?? [],
    connection_ids: d.connection_ids,
    confrontations: d.confrontations.filter((c) => accused.includes(c.person_id)),
    limits: LIMITS,
  };
}

/** the draft without connections the player removed from the board since (they live in JSON, so nothing cascades) */
async function liveDraft(s: PlayerScope, row: Row | null) {
  const draft = toDraft(row);
  if (!draft.connection_ids.length) return draft;
  const there = new Set((await prisma.board_connections.findMany({ where: { progress_id: s.progressId, connection_id: { in: big(draft.connection_ids) } }, select: { connection_id: true } })).map((c) => id(c.connection_id)));
  return { ...draft, connection_ids: draft.connection_ids.filter((c) => there.has(c)) };
}

/** GET /api/cases/:caseId/conclusion */
export async function getConclusion(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  return liveDraft(s, await readRow(prisma, s));
}

/* ------------------------------------------ what the player may choose from */

/** who can stand in the hall: everyone this player can see, except the victim */
const castWhere = (s: PlayerScope): Prisma.personsWhereInput =>
  ({ AND: [visiblePersons(s), { person_role: { not: "victim" } }, { cases_cases_victim_person_idTopersons: { none: { case_id: s.caseId } } }] });

const findingItem = "evidence_items_findings_evidence_id_progress_idToevidence_items" as const;
const findingSelect = {
  evidence_id: true, display_code: true, crop_url: true, crime_scenes: { select: { title: true } },
  [findingItem]: { select: { title: true, file_url: true, thumbnail_url: true } },
} as const satisfies Prisma.findingsSelect;
/** what the hall calls a finding: a part of a scene is saved without a name of its own, so it is called by the place; never by the clue behind it */
const findingTitle = (f: { crime_scenes: { title: string } | null; [findingItem]: { title: string } }) =>
  f.crime_scenes && f[findingItem].title === "Scene selection" ? `Found in: ${f.crime_scenes.title}` : f[findingItem].title;
const fromNode = "board_nodes_board_connections_from_node_idToboard_nodes" as const;
const toNode = "board_nodes_board_connections_to_node_idToboard_nodes" as const;

async function claimsByPerson(s: PlayerScope, personIds: bigint[]): Promise<Map<string, { name: string; claims: Claim[] }>> {
  if (!personIds.length) return new Map();
  const [people, statements, facts] = await Promise.all([
    prisma.persons.findMany({ where: { AND: [castWhere(s), { person_id: { in: personIds } }] }, select: { person_id: true, full_name: true, stated_alibi: true } }),
    prisma.statements.findMany({ where: { AND: [visibleStatements(s), { person_id: { in: personIds } }] }, select: { statement_id: true, person_id: true, statement_text: true }, orderBy: [{ display_order: "asc" }, { statement_id: "asc" }] }),
    // only what this person already told THIS player in an interview; whether it is true is not read
    prisma.progress_revealed_facts.findMany({ where: { progress_id: s.progressId, character_knowledge: { person_id: { in: personIds } } }, select: { knowledge_id: true, character_knowledge: { select: { person_id: true, fact_text: true } } }, orderBy: { knowledge_id: "asc" } }),
  ]);
  return new Map(people.map((p) => [id(p.person_id), {
    name: p.full_name,
    claims: claimsOf({
      statedAlibi: p.stated_alibi,
      statements: statements.filter((x) => x.person_id === p.person_id).map((x) => ({ id: id(x.statement_id), text: x.statement_text })),
      facts: facts.filter((f) => f.character_knowledge.person_id === p.person_id).map((f) => ({ id: id(f.knowledge_id), text: f.character_knowledge.fact_text })),
    }),
  }]));
}

/** every line this player may hear with the draft as it is saved now */
async function draftLines(s: PlayerScope, row: Row | null): Promise<{ lines: Line[]; claims: Map<string, { name: string; claims: Claim[] }> }> {
  const draft = toDraft(row);
  const [kase, claims, events] = await Promise.all([
    prisma.cases.findUniqueOrThrow({ where: { case_id: s.caseId }, select: { title: true } }),
    claimsByPerson(s, big(draft.accused_ids)),
    draft.event_ids.length ? prisma.timeline_events.findMany({
      where: { progress_id: s.progressId, event_id: { in: big(draft.event_ids) } },
      select: { event_id: true, title: true, event_time: true, event_time_end: true, time_precision: true },
    }) : [],
  ]);
  const byId = new Map(events.map((e) => [id(e.event_id), e]));
  return {
    claims,
    lines: [
      ...gatheringLines(kase.title),
      ...draft.accused_ids.map(accusationLine),
      ...[...claims].flatMap(([pid, c]) => c.claims.map((x) => claimLine(pid, c.name, x))),
      ...draft.confrontations.map((c) => spoken(`reply:${c.n}`, "confrontation", c.person_id, c.reply, c.emotion)),
      ...draft.event_ids.flatMap((e) => byId.get(e) ?? []).map((e) => eventLine({ id: id(e.event_id), at: e.event_time, end: e.event_time_end, precision: e.time_precision, title: e.title })),
      ...sealLines(),
    ],
  };
}

/** the people in the hall as they look in every other scene */
async function castOf(s: PlayerScope) {
  const [looks, people] = await Promise.all([
    looksOf(prisma, s.caseId),
    prisma.persons.findMany({
      where: castWhere(s), orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
      select: { person_id: true, full_name: true, person_role: true, status_label: true, relation_to_victim: true, age: true, occupation: true, photo_url: true },
    }),
  ]);
  return people.map((p) => ({
    person_id: id(p.person_id), full_name: p.full_name, person_role: p.person_role, status_label: p.status_label,
    relation_to_victim: p.relation_to_victim, age: p.age, occupation: p.occupation, photo_url: fileUrl(p.photo_url), appearance: looks.get(id(p.person_id))?.look ?? null,
  }));
}
const caseHead = (s: PlayerScope) => prisma.cases.findUniqueOrThrow({ where: { case_id: s.caseId }, select: { title: true, case_number: true } });

/** GET /api/cases/:caseId/conclusion/stage — everything the hall needs before the submit */
export async function getStage(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const row = await readRow(prisma, s);
  if (row?.submitted_at) throw alreadySubmitted();
  const [draft, kase, people, findings, events, connections, ready, { lines, claims }] = await Promise.all([
    liveDraft(s, row),
    caseHead(s),
    castOf(s),
    prisma.findings.findMany({ where: { progress_id: s.progressId }, select: findingSelect, orderBy: { evidence_id: "asc" } }),
    prisma.timeline_events.findMany({
      where: { progress_id: s.progressId }, orderBy: [{ event_time: "asc" }, { event_id: "asc" }],
      select: { event_id: true, title: true, event_time: true, event_time_end: true, time_precision: true, linked_person_id: true, src_evidence_id: true, evidence_items: { select: { thumbnail_url: true, file_url: true } } },
    }),
    ownConnections(prisma, s),
    hasSolution(caseId),
    draftLines(s, row),
  ]);
  const cast = new Set(people.map((p) => p.person_id));
  return {
    draft,
    can_be_concluded: ready,
    case: kase,
    cast: people,
    findings: findings.map((f) => ({ finding_id: id(f.evidence_id), display_code: f.display_code, title: findingTitle(f), image_url: fileUrl(f.crop_url ?? f[findingItem].thumbnail_url ?? f[findingItem].file_url) })),
    events: events.map((e) => ({
      event_id: id(e.event_id), title: e.title, event_time: e.event_time.toISOString(), event_time_end: e.event_time_end?.toISOString() ?? null, time_precision: e.time_precision,
      person_id: e.linked_person_id !== null && cast.has(id(e.linked_person_id)) ? id(e.linked_person_id) : null,
      evidence_id: e.src_evidence_id === null ? null : id(e.src_evidence_id),
      image_url: fileUrl(e.evidence_items?.thumbnail_url ?? e.evidence_items?.file_url),
    })),
    connections: connections.map((c) => ({ connection_id: id(c.connection_id), from_node_id: id(c.from_node_id), to_node_id: id(c.to_node_id), from: nodeName(c[fromNode]), to: nodeName(c[toNode]), relation_type: c.relation_type, custom_label: c.custom_label })),
    relation_labels: RELATION_LABELS.map((r) => r.label),
    claims: Object.fromEntries([...claims].map(([pid, c]) => [pid, c.claims.map((x) => ({ claim_key: x.key, text: x.text, source: x.source }))])),
    lines,
  };
}

const endSelect = {
  person_id: true, evidence_id: true, note_label: true, persons: { select: { full_name: true } }, evidence_items: { select: { title: true } }, timeline_events: { select: { title: true } },
  police_observations: { select: { description: true } }, statements: { select: { persons: { select: { full_name: true } } } },
} as const satisfies Prisma.board_nodesSelect;
/** a card of the player's own board, in words */
const nodeName = (n: Prisma.board_nodesGetPayload<{ select: typeof endSelect }>) =>
  n.persons?.full_name ?? n.evidence_items?.title ?? n.timeline_events?.title ?? n.note_label ?? (n.statements ? `Statement of ${n.statements.persons?.full_name ?? "a person"}` : n.police_observations ? excerpt(n.police_observations.description, 80) : "Record");
const ownConnections = (db: Db, s: PlayerScope, only?: bigint[]) => db.board_connections.findMany({
  where: { progress_id: s.progressId, ...(only ? { connection_id: { in: only } } : {}) }, orderBy: { connection_id: "asc" },
  select: { connection_id: true, from_node_id: true, to_node_id: true, relation_type: true, custom_label: true, [fromNode]: { select: endSelect }, [toNode]: { select: endSelect } },
});

/* --------------------------------------------------------------- the draft */

const refuse = (what: string, code: string) => new HttpError(404, `${what} cannot be used`, code);

/** Every chosen record is this player's and visible to him now. Hidden, missing and somebody else's look the same. */
async function assertChoices(db: Db, s: PlayerScope, c: { accused?: bigint[]; findings?: bigint[]; events?: bigint[]; connections?: bigint[] }) {
  if (c.accused?.length && (await db.persons.count({ where: { AND: [castWhere(s), { person_id: { in: c.accused } }] } })) !== c.accused.length) throw refuse("This person", "PERSON_NOT_FOUND");
  if (c.findings?.length && (await db.findings.count({ where: { progress_id: s.progressId, evidence_id: { in: c.findings } } })) !== c.findings.length) throw refuse("This finding", "FINDING_NOT_FOUND");
  if (c.events?.length && (await db.timeline_events.count({ where: { progress_id: s.progressId, event_id: { in: c.events } } })) !== c.events.length) throw refuse("This event", "EVENT_NOT_FOUND");
  if (c.connections?.length && (await db.board_connections.count({ where: { progress_id: s.progressId, connection_id: { in: c.connections } } })) !== c.connections.length) throw refuse("This connection", "CONNECTION_NOT_FOUND");
}

async function lockedDraft(tx: Prisma.TransactionClient, s: PlayerScope): Promise<Row> {
  await lockPlayer(tx, s);
  const row = await readRow(tx, s);
  if (row?.submitted_at) throw alreadySubmitted();
  return row ?? tx.final_conclusions.create({ data: { progress_id: s.progressId, reasoning_text: "", result_details: asJson(EMPTY) }, select: conclusionSelect });
}

/** PUT /api/cases/:caseId/conclusion — the fields that are sent replace the saved ones */
export async function saveDraft(userId: bigint, caseId: bigint, input: SaveDraftInput) {
  const s = await requirePlayerProgress(userId, caseId);
  return prisma.$transaction(async (tx) => {
    const row = await lockedDraft(tx, s);
    await assertChoices(tx, s, { accused: input.accused_ids, findings: input.finding_ids, events: input.event_ids, connections: input.connection_ids });
    const conclusion_id = row.conclusion_id;
    if (input.accused_ids) {
      await tx.conclusion_people.deleteMany({ where: { conclusion_id } });
      await tx.conclusion_people.createMany({ data: input.accused_ids.map((person_id) => ({ conclusion_id, person_id })) });
    }
    if (input.finding_ids) {
      await tx.conclusion_findings.deleteMany({ where: { conclusion_id } });
      await tx.conclusion_findings.createMany({ data: input.finding_ids.map((finding_id) => ({ conclusion_id, finding_id })) });
    }
    if (input.event_ids) {
      await tx.conclusion_events.deleteMany({ where: { conclusion_id } });
      await tx.conclusion_events.createMany({ data: input.event_ids.map((event_id, i) => ({ conclusion_id, event_id, order_index: i + 1 })) });
    }
    const d = draftDetails(row.result_details);
    const saved = await tx.final_conclusions.update({
      where: { conclusion_id },
      data: {
        ...(input.reasoning_text !== undefined ? { reasoning_text: input.reasoning_text } : {}),
        result_details: asJson({ ...d, scene: input.scene ?? d.scene, connection_ids: input.connection_ids?.map(id) ?? d.connection_ids } satisfies DraftDetails),
      },
      select: conclusionSelect,
    });
    return toDraft(saved);
  }, TX);
}

/** POST /api/cases/:caseId/conclusion/confront — free: no points, no new facts, nothing unlocked */
export async function confrontAccused(userId: bigint, caseId: bigint, input: ConfrontInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const personId = id(input.person_id);
  const claims = (await claimsByPerson(s, [input.person_id])).get(personId);
  return prisma.$transaction(async (tx) => {
    const row = await lockedDraft(tx, s);
    if (!row.conclusion_people.some((p) => p.person_id === input.person_id)) throw new HttpError(409, "Accuse this person first", "NOT_ACCUSED");
    const claim = claims?.claims.find((c) => c.key === input.claim_key);
    if (!claim) throw refuse("This claim", "CLAIM_NOT_FOUND");
    const finding = await tx.findings.findFirst({ where: { evidence_id: input.finding_id, progress_id: s.progressId }, select: findingSelect });
    if (!finding) throw refuse("This finding", "FINDING_NOT_FOUND");

    const d = draftDetails(row.result_details);
    let entry = d.confrontations.find((c) => c.person_id === personId && c.claim_key === claim.key && c.finding_id === id(input.finding_id));
    if (!entry) {                                       // the same click again returns the same answer
      if (d.confrontations.length >= MAX_CONFRONTATIONS) throw new HttpError(409, "They have answered enough. Seal your accusation.", "TOO_MANY_CONFRONTATIONS");
      const { text, emotion } = replyTo(personId, d.confrontations.filter((c) => c.person_id === personId).length + 1);
      entry = {
        n: d.confrontations.length + 1, person_id: personId, claim_key: claim.key, claim_text: claim.text,
        finding_id: id(input.finding_id), finding_code: finding.display_code, finding_title: findingTitle(finding), reply: text, emotion,
      };
      await tx.final_conclusions.update({ where: { conclusion_id: row.conclusion_id }, data: { result_details: asJson({ ...d, confrontations: [...d.confrontations, entry] }) } });
    }
    return {
      confrontation: entry,
      finding: { finding_id: entry.finding_id, display_code: entry.finding_code, title: entry.finding_title, image_url: fileUrl(finding.crop_url ?? finding[findingItem].thumbnail_url ?? finding[findingItem].file_url) },
      line: spoken(`reply:${entry.n}`, "confrontation", personId, entry.reply, entry.emotion),
    };
  }, TX);
}

/* -------------------------------------------------------------- the submit */

const srcFinding = {
  evidence_id: true, clue_id: true, src_evidence_id: true, image_regions: { select: { linked_evidence_id: true } },
} as const satisfies Prisma.findingsSelect;
type SrcFinding = Prisma.findingsGetPayload<{ select: typeof srcFinding }>;

const exhibitsOf = (f: SrcFinding) => [f.src_evidence_id, f.image_regions?.linked_evidence_id ?? null].filter((v) => v !== null).map(id);
const findingClues = (f: SrcFinding, facts: ClueFacts) => cluesOfFinding({ clueId: f.clue_id === null ? null : id(f.clue_id), exhibits: exhibitsOf(f) }, facts);

/** the records one exhibit or finding stands for, as refs */
function refsOf(evidenceId: bigint, findings: Map<string, SrcFinding>, facts: ClueFacts): string[] {
  const own = findings.get(id(evidenceId));
  if (!own) return [`evidence:${evidenceId}`, ...[...facts.evidenceOf].filter(([, e]) => e.includes(id(evidenceId))).map(([c]) => `clue:${c}`)];
  const clues = findingClues(own, facts);
  // a clue about one exhibit is that exhibit; a clue about several does not say which one the player saw
  const about = clues.flatMap((c) => { const e = facts.evidenceOf.get(c) ?? []; return e.length === 1 ? e : []; });
  return [...new Set([`evidence:${evidenceId}`, ...exhibitsOf(own).map((e) => `evidence:${e}`), ...clues.map((c) => `clue:${c}`), ...about.map((e) => `evidence:${e}`)])];
}

/** POST /api/cases/:caseId/conclusion/submit — scores once; every later call returns the saved result */
export async function submitConclusion(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const before = await readRow(prisma, s);
  if (before?.submitted_at) return { result: await toResult(before, s), created: false };
  if (!before) throw new HttpError(409, "Choose who you accuse first", "NOTHING_TO_SUBMIT");

  // a published case cannot change, so its solution is read outside the lock
  const facts = await loadClueFacts(caseId);
  const [full, preLines] = await Promise.all([loadSolution(caseId, facts), draftLines(s, before)]);

  const done = await prisma.$transaction(async (tx) => {
    await lockPlayer(tx, s);
    const row = await readRow(tx, s);
    if (row?.submitted_at) return { row, created: false };
    if (!row) throw new HttpError(409, "Choose who you accuse first", "NOTHING_TO_SUBMIT");
    // another tab changed the draft while the case was being read: the player has not seen what would be sealed
    if (JSON.stringify(toDraft(row)) !== JSON.stringify(toDraft(before))) throw new HttpError(409, "Your conclusion changed in another window. Review it and seal it again.", "DRAFT_CHANGED");

    const draft = toDraft(row);
    if (!draft.accused_ids.length) throw new HttpError(422, "Choose at least one person", "NO_ONE_ACCUSED");
    if (draft.finding_ids.length < MIN_FINDINGS || draft.finding_ids.length > MAX_FINDINGS) throw new HttpError(422, `Choose ${MIN_FINDINGS} to ${MAX_FINDINGS} findings`, "FINDINGS_COUNT");
    await assertChoices(tx, s, { accused: big(draft.accused_ids), findings: big(draft.finding_ids) });

    const [progress, findings, events, connections, people] = [
      await tx.case_progress.findUniqueOrThrow({ where: { progress_id: s.progressId }, select: { points_remaining: true, started_at: true } }),
      await tx.findings.findMany({ where: { progress_id: s.progressId }, select: { ...srcFinding, display_code: true, crime_scenes: { select: { title: true } }, [findingItem]: { select: { title: true } } } }),
      await tx.timeline_events.findMany({
        where: { progress_id: s.progressId, event_id: { in: big(draft.event_ids) } },
        select: {
          event_id: true, title: true, event_time: true, event_time_end: true, time_precision: true, linked_person_id: true,
          src_evidence_id: true, src_statement_id: true, police_observations: { select: { related_evidence_id: true } },
        },
      }),
      await ownConnections(tx, s, big(draft.connection_ids)),
      await tx.persons.findMany({ where: { case_id: caseId }, select: { person_id: true, full_name: true } }),
    ];
    const findingOf = new Map(findings.map((f) => [id(f.evidence_id), f]));
    const eventOf = new Map(events.map((e) => [id(e.event_id), e]));
    const orderedEvents = draft.event_ids.flatMap((e) => eventOf.get(e) ?? []);
    const nodeRefs = (n: { person_id: bigint | null; evidence_id: bigint | null }) =>
      n.person_id !== null ? [`person:${n.person_id}`] : n.evidence_id !== null ? refsOf(n.evidence_id, findingOf, facts) : [];

    const submission: Submission = {
      accused: draft.accused_ids,
      findings: draft.finding_ids.map((f) => ({ id: f, clueIds: findingClues(findingOf.get(f)!, facts) })),
      events: orderedEvents.map((e): PlayerEvent => ({
        id: id(e.event_id), title: e.title, at: e.event_time.getTime(), end: e.event_time_end?.getTime() ?? null,
        personId: e.linked_person_id === null ? null : id(e.linked_person_id),
        refs: e.src_evidence_id !== null ? refsOf(e.src_evidence_id, findingOf, facts)
          : e.src_statement_id !== null ? [`statement:${e.src_statement_id}`]
          : e.police_observations?.related_evidence_id != null ? [`evidence:${e.police_observations.related_evidence_id}`] : [],
      })),
      connections: connections.map((c) => ({ id: id(c.connection_id), from: nodeRefs(c[fromNode]), to: nodeRefs(c[toNode]), type: c.relation_type, label: c.custom_label })),
      pointsRemaining: progress.points_remaining,
    };
    const score = scoreConclusion(full.solution, submission);
    const names = new Map(people.map((p) => [id(p.person_id), p.full_name]));
    const confessions = score.outcome === "success" ? await confessionsOf(tx, score.people.correct) : new Map<string, string[]>();
    const details = buildResult({
      full, score, names, confessions, draft, preLines: preLines.lines,
      findings: draft.finding_ids.map((f) => ({ id: f, code: findingOf.get(f)!.display_code, title: findingTitle(findingOf.get(f)!) })),
      events: orderedEvents.map((e) => ({ id: id(e.event_id), title: e.title, at: e.event_time.toISOString(), end: e.event_time_end?.toISOString() ?? null, precision: e.time_precision, person: e.linked_person_id === null ? null : names.get(id(e.linked_person_id)) ?? null })),
      connections: connections.map((c) => ({ id: id(c.connection_id), type: c.relation_type, label: c.custom_label })),
    });

    const now = new Date();
    const p = score.parts;
    const saved = await tx.final_conclusions.update({
      where: { conclusion_id: row.conclusion_id },
      data: {
        submitted_at: now, overall_score: score.overall, score_people: p.people.score, score_evidence: p.evidence.score, score_timeline: p.timeline.score,
        score_relationships: p.relationships.score, score_efficiency: p.efficiency.score, result_details: asJson(details),
      },
      select: conclusionSelect,
    });
    await tx.case_progress.update({ where: { progress_id: s.progressId }, data: { status: "submitted", completed_at: now, last_activity_at: now, started_at: progress.started_at ?? now } });
    return { row: saved, created: true };
  }, TX);
  return { result: await toResult(done.row, s), created: done.created };
}

/** The words the case file gives a culprit about what they did: true facts they hide ("never", then "on_confront"). */
async function confessionsOf(db: Db, culprits: string[]): Promise<Map<string, string[]>> {
  const facts = await db.character_knowledge.findMany({
    where: { person_id: { in: big(culprits) }, is_truthful: true, disclosure: { in: ["never", "on_confront"] } },
    select: { person_id: true, fact_text: true, disclosure: true }, orderBy: { knowledge_id: "asc" },
  });
  // only a "never" fact is the deed itself: without one there are admissions, but no confession to stage
  return new Map(culprits.map((c): [string, string[]] => {
    const own = facts.filter((f) => id(f.person_id) === c);
    const deed = own.filter((f) => f.disclosure === "never");
    return [c, deed.length ? [...own.filter((f) => f.disclosure === "on_confront"), ...deed].map((f) => f.fact_text).slice(-4) : []];
  }));
}

/* -------------------------------------------------------------- the result */

function buildResult(x: {
  full: FullSolution; score: Score; names: Map<string, string>; confessions: Map<string, string[]>; preLines: Line[];
  draft: ReturnType<typeof toDraft>;
  findings: { id: string; code: string; title: string }[];
  events: { id: string; title: string; at: string; end: string | null; precision: string; person: string | null }[];
  connections: { id: string; type: string; label: string | null }[];
}) {
  const { full, score } = x;
  const person = (p: string) => ({ id: p, name: x.names.get(p) ?? "" });
  const title = (c: string | null) => (c === null ? null : full.clueTitles.get(c) ?? null);
  const importance = new Map(full.solution.clues.map((c) => [c.id, c.importance]));
  const relation = (r: string) => ({ ...full.relations.get(r)! });
  const matchOf = new Map(score.timeline.matches.map((m) => [m.solutionId, m]));
  const names = (ids: string[]) => ids.map((p) => ({ person_id: p, full_name: x.names.get(p) ?? "" }));
  const events = full.solution.timeline.map((t) => ({ id: t.id, ...full.events.get(t.id)! }));
  return {
    kind: "result" as const, v: 1 as const,
    outcome: score.outcome, reasons: score.reasons, weighted_score: score.weighted, ceiling: score.ceiling,
    weights: Object.fromEntries(Object.entries(score.parts).map(([k, v]) => [k, v.weight])),
    accused: { correct: names(score.people.correct), innocent: names(score.people.innocent), missed: names(score.people.missed) },
    evidence: {
      chosen: x.findings.map((f) => {
        const v = score.evidence.verdicts.find((e) => e.id === f.id)!;
        return { finding_id: f.id, display_code: f.code, title: f.title, verdict: v.verdict, proves: title(v.clueId) };
      }),
      missed: score.evidence.missed.map((c) => ({ title: title(c), importance: importance.get(c) })),
      not_collectable: score.evidence.notCollectable.map((c) => ({ title: title(c), importance: importance.get(c) })),
    },
    timeline: {
      player: x.events.map((e, i) => ({ event_id: e.id, order: i + 1, title: e.title, event_time: e.at, event_time_end: e.end, time_precision: e.precision, person: e.person, matched: score.timeline.matches.some((m) => m.eventId === e.id) })),
      truth: full.solution.timeline.map((t) => {
        const m = matchOf.get(t.id), e = full.events.get(t.id)!;
        return {
          seq: t.seq, title: e.title, occurred_at: e.at?.toISOString() ?? null, matched_event_id: m?.eventId ?? null,
          time: m?.time ?? null, person_ok: m?.person ?? null, not_collectable: score.timeline.notCollectable.includes(t.id),
        };
      }),
      order_score: score.timeline.order,
    },
    relationships: {
      found: score.relationships.matches.map((m) => ({ ...relation(m.solutionId), type_ok: m.type, connection: x.connections.find((c) => c.id === m.connectionId)! })),
      missed: score.relationships.missed.map(relation),
      not_graded: score.relationships.notGraded.map(relation),
      extra: score.relationships.extra.map((c) => x.connections.find((k) => k.id === c)!),
    },
    confrontations: x.draft.confrontations,
    narrative: full.narrative,
    confession_shown: [...x.confessions.values()].some((c) => c.length > 0),
    // frozen, so a replay speaks the same sentences for ever
    lines: [
      ...x.preLines,
      ...verdictLines({
        outcome: score.outcome, reasons: score.reasons, correct: score.people.correct.map((p) => ({ ...person(p), confession: x.confessions.get(p) ?? [] })),
        innocent: score.people.innocent.map(person), missed: score.people.missed.map(person),
      }),
      ...truthLines(full.narrative, events, score.overall),
    ],
  };
}
type ResultDetails = ReturnType<typeof buildResult>;

async function toResult(row: Row, s: PlayerScope) {
  const d = row.result_details as unknown as ResultDetails;
  if (!row.submitted_at || d?.kind !== "result") throw new Error("finale: a submitted conclusion has no result");
  const pictures = await prisma.findings.findMany({ where: { progress_id: s.progressId, evidence_id: { in: big(d.evidence.chosen.map((f) => f.finding_id)) } }, select: findingSelect });
  // the pictures of the two stories: the exhibit an event was put on the timeline with, or the one behind the true event when this player had it
  const picture = { thumbnail_url: true, file_url: true } as const, pic = (e: { thumbnail_url: string | null; file_url: string | null } | null | undefined) => fileUrl(e?.thumbnail_url ?? e?.file_url);
  const [kase, cast, own, real] = await Promise.all([
    caseHead(s), castOf(s),
    prisma.timeline_events.findMany({ where: { progress_id: s.progressId, event_id: { in: big(d.timeline.player.map((e) => e.event_id)) } }, select: { event_id: true, evidence_items: { select: picture } } }),
    prisma.solution_timeline.findMany({ where: { case_id: s.caseId, match_evidence_id: { not: null } }, select: { seq: true, match_evidence_id: true } }),
  ]);
  const seen = await prisma.evidence_items.findMany({ where: { AND: [visibleEvidence(s), notInsideADevice(), { evidence_id: { in: real.flatMap((t) => t.match_evidence_id ?? []) } }] }, select: { evidence_id: true, ...picture } });
  const ofEvent = new Map(own.map((e) => [id(e.event_id), pic(e.evidence_items)])), ofTruth = new Map(real.map((t) => [t.seq, pic(seen.find((e) => e.evidence_id === t.match_evidence_id))]));
  const url = new Map(pictures.map((f) => [id(f.evidence_id), fileUrl(f.crop_url ?? f[findingItem].thumbnail_url ?? f[findingItem].file_url)]));
  const { kind: _kind, v: _v, ...rest } = d;
  return {
    submitted_at: row.submitted_at.toISOString(),
    case: kase,
    cast,                       // the ending is played by the same people, also when it is opened again later
    scores: {
      overall: row.overall_score!.toNumber(), people: row.score_people?.toNumber() ?? null, evidence: row.score_evidence?.toNumber() ?? null,
      timeline: row.score_timeline?.toNumber() ?? null, relationships: row.score_relationships?.toNumber() ?? null, efficiency: row.score_efficiency?.toNumber() ?? null,
    },
    reasoning_text: row.reasoning_text,
    ...rest,
    evidence: { ...rest.evidence, chosen: rest.evidence.chosen.map((f) => ({ ...f, image_url: url.get(f.finding_id) ?? null })) },
    timeline: {
      ...rest.timeline,
      player: rest.timeline.player.map((e) => ({ ...e, image_url: ofEvent.get(e.event_id) ?? null })),
      truth: rest.timeline.truth.map((t) => ({ ...t, image_url: (t.matched_event_id ? ofEvent.get(t.matched_event_id) : null) ?? ofTruth.get(t.seq) ?? null })),
    },
  };
}

/** GET /api/cases/:caseId/conclusion/result — the saved result; nothing is scored again */
export async function getResult(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const row = await readRow(prisma, s);
  if (!row?.submitted_at) throw new HttpError(409, "Seal your conclusion first", "CONCLUSION_NOT_SUBMITTED");
  return toResult(row, s);
}

/** POST /api/cases/:caseId/conclusion/voice — a line of the scene this player has reached, named by its id */
export async function voiceOfLine(userId: bigint, caseId: bigint, lineId: string) {
  const s = await requirePlayerProgress(userId, caseId);
  const row = await readRow(prisma, s);
  const lines = row?.submitted_at ? (row.result_details as unknown as ResultDetails).lines : (await draftLines(s, row)).lines;
  const line = lines.find((l) => l.line_id === lineId);
  // a line of the ending asked for before the submit looks exactly like one that does not exist
  if (!line) throw new HttpError(404, "Line not found", "LINE_NOT_FOUND");
  return speakLine(line);
}
