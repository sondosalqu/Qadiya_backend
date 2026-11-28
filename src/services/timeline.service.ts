import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { notInsideADevice } from "./evidence.service.js";
import {
  requirePlayerProgress, visibleEvidence, visibleObservations, visiblePersons, visibleReports, visibleStatements, type PlayerScope,
} from "./player-access.service.js";
import type { CreateConflictInput, CreateEventInput, UpdateEventInput } from "../validators/timeline.validator.js";

/* =====================================================================
   The player's Investigation Timeline (timeline_events + timeline_conflicts).

   - Every event belongs to the player's progress_id (token + case in the URL), never the request's.
   - Every event has ONE real source the player can see now:
       evidence     a visible police exhibit outside every device, or one of his own findings
       statement    a visible statement of a visible person   → always a "claim"
       report       a visible police report
       observation  a visible police observation
     Anything else is 404 SOURCE_NOT_FOUND (hidden, other case or missing look the same).
   - The linked person, when given, must be visible. A statement's event links its author by default.
   - Times are instants (the web sends Asia/Hebron time with its offset). exact / approx have no end;
     a range has an end at or after the start.
   - An event used by a SUBMITTED final conclusion cannot be deleted (409). The database cascade
     would remove it from the conclusion, and its lock trigger does not fire inside a cascade.
   - Titles of sources are read when the timeline is read, with the same checks.
   ===================================================================== */

type Db = Prisma.TransactionClient | typeof prisma;
type Kind = CreateEventInput["source"]["kind"];

const id = (v: bigint) => v.toString();
const iso = (d: Date | null) => (d ? d.toISOString() : null);

const column = { evidence: "src_evidence_id", statement: "src_statement_id", report: "src_report_id", observation: "src_observation_id" } as const;

function evidenceWhere(s: PlayerScope): Prisma.evidence_itemsWhereInput {
  return {
    OR: [
      { AND: [visibleEvidence(s), notInsideADevice()] },
      { case_id: s.caseId, origin_type: "investigator", progress_id: s.progressId },
    ],
  };
}

/** the source if this player can see it now, else null */
async function visibleSource(db: Db, s: PlayerScope, kind: Kind, refId: bigint): Promise<{ authorId: bigint | null } | null> {
  switch (kind) {
    case "evidence":
      return (await db.evidence_items.findFirst({ where: { AND: [evidenceWhere(s), { evidence_id: refId }] }, select: { evidence_id: true } })) ? { authorId: null } : null;
    case "statement": {
      const st = await db.statements.findFirst({
        where: { AND: [visibleStatements(s), { persons: visiblePersons(s) }, { statement_id: refId }] },
        select: { person_id: true },
      });
      return st ? { authorId: st.person_id } : null;
    }
    case "report":
      return (await db.police_reports.findFirst({ where: { AND: [visibleReports(s), { report_id: refId }] }, select: { report_id: true } })) ? { authorId: null } : null;
    case "observation":
      return (await db.police_observations.findFirst({ where: { AND: [visibleObservations(s), { observation_id: refId }] }, select: { observation_id: true } })) ? { authorId: null } : null;
  }
}

async function assertVisiblePerson(db: Db, s: PlayerScope, personId: bigint) {
  const p = await db.persons.findFirst({ where: { AND: [visiblePersons(s), { person_id: personId }] }, select: { person_id: true } });
  if (!p) throw new HttpError(404, "This person cannot be linked", "PERSON_NOT_FOUND");
}

function checkTimes(precision: string, start: Date, end: Date | null) {
  if (precision === "range") {
    if (!end) throw new HttpError(422, "A time range needs an end", "VALIDATION_ERROR");
    if (end < start) throw new HttpError(422, "The end is before the start", "VALIDATION_ERROR");
  } else if (end) {
    throw new HttpError(422, "Only a time range has an end", "VALIDATION_ERROR");
  }
}

/** the player's event or 404 (never another player's) */
async function ownEvent(db: Db, s: PlayerScope, eventId: bigint) {
  if (typeof eventId !== "bigint") throw new Error("timeline: eventId is not a bigint");
  const ev = await db.timeline_events.findFirst({
    where: { event_id: eventId, progress_id: s.progressId },
    select: { event_id: true, src_statement_id: true, event_time: true, time_precision: true, event_time_end: true },
  });
  if (!ev) throw new HttpError(404, "Event not found", "EVENT_NOT_FOUND");
  return ev;
}

const eventSelect = {
  event_id: true, event_time: true, time_precision: true, event_time_end: true, title: true, description: true,
  claim_status: true, linked_person_id: true, created_at: true,
  src_evidence_id: true, src_statement_id: true, src_report_id: true, src_observation_id: true, src_message_id: true,
} as const;
type EventRow = Prisma.timeline_eventsGetPayload<{ select: typeof eventSelect }>;

function sourceOf(e: EventRow): { kind: Kind | "message"; ref: bigint } {
  if (e.src_evidence_id !== null) return { kind: "evidence", ref: e.src_evidence_id };
  if (e.src_statement_id !== null) return { kind: "statement", ref: e.src_statement_id };
  if (e.src_report_id !== null) return { kind: "report", ref: e.src_report_id };
  if (e.src_observation_id !== null) return { kind: "observation", ref: e.src_observation_id };
  return { kind: "message", ref: e.src_message_id! };
}

/** titles of sources and names of linked people, read now with the visibility checks */
async function labelsFor(s: PlayerScope, rows: EventRow[]) {
  const ids = (k: string) => rows.map(sourceOf).filter((x) => x.kind === k).map((x) => x.ref);
  const labels = new Map<string, string>();
  const [ev, st, rp, ob, people] = await Promise.all([
    ids("evidence").length ? prisma.evidence_items.findMany({
      where: { AND: [evidenceWhere(s), { evidence_id: { in: ids("evidence") } }] },
      select: { evidence_id: true, code: true, title: true, findings_findings_evidence_id_progress_idToevidence_items: { select: { display_code: true } } },
    }) : [],
    ids("statement").length ? prisma.statements.findMany({
      where: { AND: [visibleStatements(s), { persons: visiblePersons(s) }, { statement_id: { in: ids("statement") } }] },
      select: { statement_id: true, title: true, persons: { select: { full_name: true } } },
    }) : [],
    ids("report").length ? prisma.police_reports.findMany({ where: { AND: [visibleReports(s), { report_id: { in: ids("report") } }] }, select: { report_id: true, title: true } }) : [],
    ids("observation").length ? prisma.police_observations.findMany({ where: { AND: [visibleObservations(s), { observation_id: { in: ids("observation") } }] }, select: { observation_id: true, location: true, description: true } }) : [],
    prisma.persons.findMany({
      where: { AND: [visiblePersons(s), { person_id: { in: rows.map((r) => r.linked_person_id).filter((v): v is bigint => v !== null) } }] },
      select: { person_id: true, full_name: true },
    }),
  ]);
  for (const r of ev) {
    const code = r.code ?? r.findings_findings_evidence_id_progress_idToevidence_items?.display_code;
    labels.set(`evidence:${r.evidence_id}`, code ? `${code}: ${r.title}` : r.title);
  }
  for (const r of st) labels.set(`statement:${r.statement_id}`, `Statement: ${r.persons.full_name}${r.title ? ` (${r.title})` : ""}`);
  for (const r of rp) labels.set(`report:${r.report_id}`, `Report: ${r.title}`);
  for (const r of ob) labels.set(`observation:${r.observation_id}`, `Observation: ${r.location ? `${r.location}: ` : ""}${r.description.slice(0, 60)}`);
  const names = new Map(people.map((p) => [id(p.person_id), p.full_name]));
  return { labels, names };
}

async function lockedEventIds(s: PlayerScope, eventIds: bigint[]): Promise<Set<string>> {
  if (eventIds.length === 0) return new Set();
  const rows = await prisma.conclusion_events.findMany({
    where: { event_id: { in: eventIds }, final_conclusions: { progress_id: s.progressId, submitted_at: { not: null } } },
    select: { event_id: true },
  });
  return new Set(rows.map((r) => id(r.event_id)));
}

async function readTimeline(s: PlayerScope) {
  const [rows, conflicts] = await Promise.all([
    prisma.timeline_events.findMany({ where: { progress_id: s.progressId }, select: eventSelect, orderBy: [{ event_time: "asc" }, { event_id: "asc" }] }),
    prisma.timeline_conflicts.findMany({ where: { progress_id: s.progressId }, select: { conflict_id: true, event_a_id: true, event_b_id: true, note: true }, orderBy: { conflict_id: "asc" } }),
  ]);
  const [{ labels, names }, locked] = await Promise.all([labelsFor(s, rows), lockedEventIds(s, rows.map((r) => r.event_id))]);
  return {
    events: rows.map((e) => {
      const src = sourceOf(e);
      const person = e.linked_person_id !== null && names.has(id(e.linked_person_id)) ? e.linked_person_id : null;
      return {
        event_id: id(e.event_id),
        event_time: iso(e.event_time),
        time_precision: e.time_precision,
        event_time_end: iso(e.event_time_end),
        title: e.title,
        description: e.description,
        claim_status: e.claim_status,
        source: { kind: src.kind, ref_id: id(src.ref), title: labels.get(`${src.kind}:${src.ref}`) ?? null },
        linked_person: person === null ? null : { person_id: id(person), full_name: names.get(id(person))! },
        in_submitted_conclusion: locked.has(id(e.event_id)),
        created_at: iso(e.created_at),
      };
    }),
    conflicts: conflicts.map((c) => ({ conflict_id: id(c.conflict_id), event_a_id: id(c.event_a_id), event_b_id: id(c.event_b_id), note: c.note })),
  };
}

/* ============================================================== endpoints */

/** GET /api/cases/:caseId/timeline */
export async function getTimeline(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  return readTimeline(s);
}

/** POST /api/cases/:caseId/timeline */
export async function createEvent(userId: bigint, caseId: bigint, input: CreateEventInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const eventId = await prisma.$transaction(async (tx) => {
    const src = await visibleSource(tx, s, input.source.kind, input.source.ref_id);
    if (!src) throw new HttpError(404, "This source cannot be used", "SOURCE_NOT_FOUND");

    const isStatement = input.source.kind === "statement";
    if (isStatement && input.claim_status === "documented")
      throw new HttpError(422, "A statement is a claim: it cannot be recorded as documented", "STATEMENT_IS_CLAIM");
    const claim = isStatement ? "claim" : input.claim_status ?? "documented";

    const personId = input.linked_person_id ?? (isStatement ? src.authorId : null);
    if (personId !== null && personId !== undefined) await assertVisiblePerson(tx, s, personId);

    const ev = await tx.timeline_events.create({
      data: {
        progress_id: s.progressId,
        event_time: input.event_time,
        time_precision: input.time_precision,
        event_time_end: input.time_precision === "range" ? input.event_time_end ?? null : null,
        title: input.title,
        description: input.description ?? null,
        claim_status: claim,
        [column[input.source.kind]]: input.source.ref_id,
        linked_person_id: personId ?? null,
      },
      select: { event_id: true },
    });
    return ev.event_id;
  });
  const timeline = await readTimeline(s);
  return { event: timeline.events.find((e) => e.event_id === id(eventId))! };
}

/** PATCH /api/cases/:caseId/timeline/:eventId (the source never changes) */
export async function updateEvent(userId: bigint, caseId: bigint, eventId: bigint, input: UpdateEventInput) {
  const s = await requirePlayerProgress(userId, caseId);
  await prisma.$transaction(async (tx) => {
    const ev = await ownEvent(tx, s, eventId);
    if (ev.src_statement_id !== null && input.claim_status === "documented")
      throw new HttpError(422, "A statement is a claim: it cannot be recorded as documented", "STATEMENT_IS_CLAIM");

    const precision = input.time_precision ?? ev.time_precision;
    const start = input.event_time ?? ev.event_time;
    // switching away from a range drops its end; otherwise keep what is stored unless a new one is given
    const end = precision === "range" ? (input.event_time_end !== undefined ? input.event_time_end : ev.event_time_end) : (input.event_time_end ?? null);
    checkTimes(precision, start, end);

    if (input.linked_person_id !== undefined && input.linked_person_id !== null) await assertVisiblePerson(tx, s, input.linked_person_id);

    await tx.timeline_events.update({
      where: { event_id: eventId },
      data: {
        event_time: start,
        time_precision: precision,
        event_time_end: end,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.claim_status !== undefined ? { claim_status: input.claim_status } : {}),
        ...(input.linked_person_id !== undefined ? { linked_person_id: input.linked_person_id } : {}),
      },
    });
  });
  const timeline = await readTimeline(s);
  return { event: timeline.events.find((e) => e.event_id === id(eventId))! };
}

/** DELETE /api/cases/:caseId/timeline/:eventId */
export async function deleteEvent(userId: bigint, caseId: bigint, eventId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  await prisma.$transaction(async (tx) => {
    await ownEvent(tx, s, eventId);
    const used = await tx.conclusion_events.findFirst({
      where: { event_id: eventId, final_conclusions: { progress_id: s.progressId, submitted_at: { not: null } } },
      select: { event_id: true },
    });
    if (used) throw new HttpError(409, "This event is part of your submitted final conclusion and cannot be deleted", "EVENT_IN_SUBMITTED_CONCLUSION");
    await tx.timeline_events.delete({ where: { event_id: eventId } });     // its conflicts, note attachments and board node go with it
  });
}

/** POST /api/cases/:caseId/timeline/conflicts — the same pair twice returns the existing one */
export async function createConflict(userId: bigint, caseId: bigint, input: CreateConflictInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const [a, b] = input.event_a_id < input.event_b_id ? [input.event_a_id, input.event_b_id] : [input.event_b_id, input.event_a_id];
  const result = await prisma.$transaction(async (tx) => {
    await ownEvent(tx, s, a);
    await ownEvent(tx, s, b);
    const existing = await tx.timeline_conflicts.findFirst({ where: { event_a_id: a, event_b_id: b, progress_id: s.progressId }, select: { conflict_id: true } });
    if (existing) return { conflictId: existing.conflict_id, created: false };
    const c = await tx.timeline_conflicts.create({ data: { progress_id: s.progressId, event_a_id: a, event_b_id: b, note: input.note ?? null }, select: { conflict_id: true } });
    return { conflictId: c.conflict_id, created: true };
  });
  const c = await prisma.timeline_conflicts.findUniqueOrThrow({ where: { conflict_id: result.conflictId }, select: { conflict_id: true, event_a_id: true, event_b_id: true, note: true } });
  return { conflict: { conflict_id: id(c.conflict_id), event_a_id: id(c.event_a_id), event_b_id: id(c.event_b_id), note: c.note }, created: result.created };
}

/** DELETE /api/cases/:caseId/timeline/conflicts/:conflictId */
export async function deleteConflict(userId: bigint, caseId: bigint, conflictId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const r = await prisma.timeline_conflicts.deleteMany({ where: { conflict_id: conflictId, progress_id: s.progressId } });
  if (r.count === 0) throw new HttpError(404, "Conflict not found", "CONFLICT_NOT_FOUND");
}
