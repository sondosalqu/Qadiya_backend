import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { notInsideADevice } from "./evidence.service.js";
import { requirePlayerProgress, visibleEvidence, visiblePersons, visibleStatements, type PlayerScope } from "./player-access.service.js";
import type { AttachmentInput, CreateNoteInput, UpdateNoteInput } from "../validators/notebook.validator.js";

/* =====================================================================
   The player's Notebook (notebook_notes + note_attachments).

   - Every note belongs to the player's progress_id from requirePlayerProgress (the token's
     user and the case in the URL). It is never taken from the request.
   - Every query on a note has "progress_id = this player", so another player's note is 404,
     the same answer as a note that does not exist.
   - An attachment points to a record the player can see right now:
       evidence        a visible police exhibit outside every device, or one of his own findings
       person          a visible person
       statement       a visible statement of a visible person
       timeline_event  one of his own timeline events
     Anything else is 404 REF_NOT_FOUND, whether it is hidden, of another case or missing.
     Files inside a device stay out until opening a device is recorded (docs/TODO.md).
   - Titles of attachments are read when the notes are read, with the same checks: no text
     of a record is copied into the notebook.
   ===================================================================== */

type Db = Prisma.TransactionClient | typeof prisma;
type Kind = AttachmentInput["kind"];

const id = (v: bigint) => v.toString();
const iso = (d: Date) => d.toISOString();

const where = {
  evidence: (s: PlayerScope): Prisma.evidence_itemsWhereInput => ({
    OR: [
      { AND: [visibleEvidence(s), notInsideADevice()] },
      { case_id: s.caseId, origin_type: "investigator", progress_id: s.progressId },
    ],
  }),
  person: (s: PlayerScope): Prisma.personsWhereInput => visiblePersons(s),
  statement: (s: PlayerScope): Prisma.statementsWhereInput => ({ AND: [visibleStatements(s), { persons: visiblePersons(s) }] }),
  timeline_event: (s: PlayerScope): Prisma.timeline_eventsWhereInput => ({ progress_id: s.progressId }),
};

/** ids (as strings) of the records of one kind this player may see, among the given ones */
async function visibleIds(db: Db, s: PlayerScope, kind: Kind, ids: bigint[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  switch (kind) {
    case "evidence":
      return new Set((await db.evidence_items.findMany({ where: { AND: [where.evidence(s), { evidence_id: { in: ids } }] }, select: { evidence_id: true } })).map((r) => id(r.evidence_id)));
    case "person":
      return new Set((await db.persons.findMany({ where: { AND: [where.person(s), { person_id: { in: ids } }] }, select: { person_id: true } })).map((r) => id(r.person_id)));
    case "statement":
      return new Set((await db.statements.findMany({ where: { AND: [where.statement(s), { statement_id: { in: ids } }] }, select: { statement_id: true } })).map((r) => id(r.statement_id)));
    case "timeline_event":
      return new Set((await db.timeline_events.findMany({ where: { AND: [where.timeline_event(s), { event_id: { in: ids } }] }, select: { event_id: true } })).map((r) => id(r.event_id)));
  }
}

/** every ref must be visible to this player, else 404 (nothing tells hidden from missing) */
async function assertVisible(db: Db, s: PlayerScope, refs: AttachmentInput[]) {
  for (const kind of ["evidence", "person", "statement", "timeline_event"] as const) {
    const ids = refs.filter((r) => r.kind === kind).map((r) => r.ref_id);
    const ok = await visibleIds(db, s, kind, ids);
    if (ids.some((x) => !ok.has(id(x)))) throw new HttpError(404, "This record cannot be attached", "REF_NOT_FOUND");
  }
}

const column = { evidence: "evidence_id", person: "person_id", statement: "statement_id", timeline_event: "timeline_event_id" } as const;

/** unique refs, in the order given */
function uniqueRefs(refs: AttachmentInput[]): AttachmentInput[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const k = `${r.kind}:${r.ref_id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function refOf(a: { evidence_id: bigint | null; person_id: bigint | null; statement_id: bigint | null; timeline_event_id: bigint | null }): { kind: Kind; ref: bigint } {
  if (a.evidence_id !== null) return { kind: "evidence", ref: a.evidence_id };
  if (a.person_id !== null) return { kind: "person", ref: a.person_id };
  if (a.statement_id !== null) return { kind: "statement", ref: a.statement_id };
  return { kind: "timeline_event", ref: a.timeline_event_id! };
}

/** the player's note or 404 (never another player's) */
async function ownNote(db: Db, s: PlayerScope, noteId: bigint) {
  if (typeof noteId !== "bigint") throw new Error("notebook: noteId is not a bigint");
  const note = await db.notebook_notes.findFirst({ where: { note_id: noteId, progress_id: s.progressId }, select: { note_id: true } });
  if (!note) throw new HttpError(404, "Note not found", "NOTE_NOT_FOUND");
  return note;
}

const noteSelect = {
  note_id: true, category: true, title: true, body: true, is_pinned: true, created_at: true, updated_at: true,
  note_attachments: { select: { attachment_id: true, evidence_id: true, person_id: true, statement_id: true, timeline_event_id: true }, orderBy: { attachment_id: "asc" } },
} as const;
type NoteRow = Prisma.notebook_notesGetPayload<{ select: typeof noteSelect }>;

/** titles of the attachments of these notes, read now with the visibility checks */
async function titlesFor(s: PlayerScope, notes: NoteRow[]): Promise<Map<string, string>> {
  const byKind: Record<Kind, bigint[]> = { evidence: [], person: [], statement: [], timeline_event: [] };
  for (const n of notes) for (const a of n.note_attachments) { const r = refOf(a); byKind[r.kind].push(r.ref); }
  const titles = new Map<string, string>();

  if (byKind.evidence.length) {
    const rows = await prisma.evidence_items.findMany({
      where: { AND: [where.evidence(s), { evidence_id: { in: byKind.evidence } }] },
      select: { evidence_id: true, code: true, title: true, findings_findings_evidence_id_progress_idToevidence_items: { select: { display_code: true } } },
    });
    for (const r of rows) {
      const code = r.code ?? r.findings_findings_evidence_id_progress_idToevidence_items?.display_code;
      titles.set(`evidence:${r.evidence_id}`, code ? `${code}: ${r.title}` : r.title);
    }
  }
  if (byKind.person.length)
    for (const r of await prisma.persons.findMany({ where: { AND: [where.person(s), { person_id: { in: byKind.person } }] }, select: { person_id: true, full_name: true } }))
      titles.set(`person:${r.person_id}`, r.full_name);
  if (byKind.statement.length)
    for (const r of await prisma.statements.findMany({
      where: { AND: [where.statement(s), { statement_id: { in: byKind.statement } }] },
      select: { statement_id: true, title: true, statement_text: true, persons: { select: { full_name: true } } },
    }))
      titles.set(`statement:${r.statement_id}`, `${r.persons.full_name}: ${r.title ?? r.statement_text.slice(0, 60)}`);
  if (byKind.timeline_event.length)
    for (const r of await prisma.timeline_events.findMany({ where: { AND: [where.timeline_event(s), { event_id: { in: byKind.timeline_event } }] }, select: { event_id: true, title: true } }))
      titles.set(`timeline_event:${r.event_id}`, r.title);
  return titles;
}

function toPlayerNotes(notes: NoteRow[], titles: Map<string, string>) {
  return notes.map((n) => ({
    note_id: id(n.note_id),
    category: n.category,
    title: n.title,
    body: n.body,
    is_pinned: n.is_pinned,
    created_at: iso(n.created_at),
    updated_at: iso(n.updated_at),
    // an attachment whose record is no longer visible is left out (its title would tell what it is)
    attachments: n.note_attachments.flatMap((a) => {
      const r = refOf(a);
      const title = titles.get(`${r.kind}:${r.ref}`);
      return title === undefined ? [] : [{ attachment_id: id(a.attachment_id), kind: r.kind, ref_id: id(r.ref), title }];
    }),
  }));
}

async function readNotes(s: PlayerScope, noteIds?: bigint[]) {
  const rows = await prisma.notebook_notes.findMany({
    where: { progress_id: s.progressId, ...(noteIds ? { note_id: { in: noteIds } } : {}) },
    select: noteSelect,
    orderBy: [{ is_pinned: "desc" }, { updated_at: "desc" }, { note_id: "desc" }],
  });
  return toPlayerNotes(rows, await titlesFor(s, rows));
}

async function readOne(s: PlayerScope, noteId: bigint) {
  const [note] = await readNotes(s, [noteId]);
  if (!note) throw new HttpError(404, "Note not found", "NOTE_NOT_FOUND");
  return note;
}

/* ============================================================== endpoints */

/** GET /api/cases/:caseId/notes */
export async function listNotes(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  return { notes: await readNotes(s) };
}

/** POST /api/cases/:caseId/notes */
export async function createNote(userId: bigint, caseId: bigint, input: CreateNoteInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const refs = uniqueRefs(input.attachments ?? []);
  const noteId = await prisma.$transaction(async (tx) => {
    await assertVisible(tx, s, refs);
    const note = await tx.notebook_notes.create({
      data: { progress_id: s.progressId, category: input.category, title: input.title, body: input.body ?? null, is_pinned: input.is_pinned ?? false },
      select: { note_id: true },
    });
    if (refs.length)
      await tx.note_attachments.createMany({ data: refs.map((r) => ({ note_id: note.note_id, [column[r.kind]]: r.ref_id })) });
    return note.note_id;
  });
  return { note: await readOne(s, noteId) };
}

/** PATCH /api/cases/:caseId/notes/:noteId — attachments, when given, replace the whole set */
export async function updateNote(userId: bigint, caseId: bigint, noteId: bigint, input: UpdateNoteInput) {
  const s = await requirePlayerProgress(userId, caseId);
  await prisma.$transaction(async (tx) => {
    await ownNote(tx, s, noteId);
    await tx.notebook_notes.update({
      where: { note_id: noteId },
      data: {
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.is_pinned !== undefined ? { is_pinned: input.is_pinned } : {}),
        updated_at: new Date(),
      },
    });
    if (input.attachments !== undefined) {
      const refs = uniqueRefs(input.attachments);
      await assertVisible(tx, s, refs);
      await tx.note_attachments.deleteMany({ where: { note_id: noteId } });
      if (refs.length)
        await tx.note_attachments.createMany({ data: refs.map((r) => ({ note_id: noteId, [column[r.kind]]: r.ref_id })) });
    }
  });
  return { note: await readOne(s, noteId) };
}

/** PUT /api/cases/:caseId/notes/:noteId/pin */
export async function setPinned(userId: bigint, caseId: bigint, noteId: bigint, pinned: boolean) {
  const s = await requirePlayerProgress(userId, caseId);
  await ownNote(prisma, s, noteId);
  await prisma.notebook_notes.update({ where: { note_id: noteId }, data: { is_pinned: pinned } });   // pinning is not an edit: updated_at stays
  return { note: await readOne(s, noteId) };
}

/** DELETE /api/cases/:caseId/notes/:noteId */
export async function deleteNote(userId: bigint, caseId: bigint, noteId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  await ownNote(prisma, s, noteId);
  await prisma.notebook_notes.delete({ where: { note_id: noteId } });       // its attachments go with it (CASCADE)
}

/** POST /api/cases/:caseId/notes/:noteId/attachments — the same record twice returns the existing one */
export async function addAttachment(userId: bigint, caseId: bigint, noteId: bigint, ref: AttachmentInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const created = await prisma.$transaction(async (tx) => {
    await ownNote(tx, s, noteId);
    await assertVisible(tx, s, [ref]);
    const existing = await tx.note_attachments.findFirst({ where: { note_id: noteId, [column[ref.kind]]: ref.ref_id }, select: { attachment_id: true } });
    if (existing) return false;
    const count = await tx.note_attachments.count({ where: { note_id: noteId } });
    if (count >= 20) throw new HttpError(422, "A note can have at most 20 attachments", "TOO_MANY_ATTACHMENTS");
    await tx.note_attachments.create({ data: { note_id: noteId, [column[ref.kind]]: ref.ref_id } });
    await tx.notebook_notes.update({ where: { note_id: noteId }, data: { updated_at: new Date() } });
    return true;
  });
  return { note: await readOne(s, noteId), created };
}

/** DELETE /api/cases/:caseId/notes/:noteId/attachments/:attachmentId */
export async function removeAttachment(userId: bigint, caseId: bigint, noteId: bigint, attachmentId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  await prisma.$transaction(async (tx) => {
    await ownNote(tx, s, noteId);
    const r = await tx.note_attachments.deleteMany({ where: { attachment_id: attachmentId, note_id: noteId } });
    if (r.count === 0) throw new HttpError(404, "Attachment not found", "ATTACHMENT_NOT_FOUND");
    await tx.notebook_notes.update({ where: { note_id: noteId }, data: { updated_at: new Date() } });
  });
  return { note: await readOne(s, noteId) };
}
