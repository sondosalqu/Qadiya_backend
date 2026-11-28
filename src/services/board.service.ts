import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { fileUrl } from "./case-file.service.js";
import { notInsideADevice } from "./evidence.service.js";
import {
  requirePlayerProgress, visibleEvidence, visibleObservations, visiblePersons, visibleReports, visibleStatements, type PlayerScope,
} from "./player-access.service.js";
import type { AddConnectionInput, AddNodeInput } from "../validators/board.validator.js";

/* =====================================================================
   The player's Investigation Board (board_nodes + board_connections).

   - Every node and connection belongs to the player's progress_id (token + case in the URL).
   - A node POINTS to the original record (person, evidence, statement, report, observation, or one of
     his timeline events) that he can see now; otherwise 404 REF_NOT_FOUND. Nothing of the record is
     copied: titles and pictures are read when the board is read, with the same checks. A node whose
     record is not visible any more is left out (with its connections).
   - A sticky note is the player's own text (note_label), shown as a note, never as a record.
   - The same record (or the same sticky text) is on the board once; adding it again returns the node.
   - One connection per pair of nodes, whatever the direction; adding another one changes it.
   - Adds run under a per-player transaction lock, so two quick clicks cannot make two nodes.
   ===================================================================== */

type Db = Prisma.TransactionClient | typeof prisma;
type RefKind = Exclude<AddNodeInput["kind"], "note">;

const id = (v: bigint) => v.toString();
const num = (v: Prisma.Decimal) => v.toNumber();

const column = {
  person: "person_id", evidence: "evidence_id", statement: "statement_id", report: "report_id",
  observation: "observation_id", timeline_event: "timeline_event_id",
} as const;

function evidenceWhere(s: PlayerScope): Prisma.evidence_itemsWhereInput {
  return {
    OR: [
      { AND: [visibleEvidence(s), notInsideADevice()] },
      { case_id: s.caseId, origin_type: "investigator", progress_id: s.progressId },
    ],
  };
}

/** ids (as strings) of the records of one kind this player may see, among the given ones */
async function visibleIds(db: Db, s: PlayerScope, kind: RefKind, ids: bigint[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const pick = <T,>(rows: T[], f: (r: T) => bigint) => new Set(rows.map((r) => id(f(r))));
  switch (kind) {
    case "person":
      return pick(await db.persons.findMany({ where: { AND: [visiblePersons(s), { person_id: { in: ids } }] }, select: { person_id: true } }), (r) => r.person_id);
    case "evidence":
      return pick(await db.evidence_items.findMany({ where: { AND: [evidenceWhere(s), { evidence_id: { in: ids } }] }, select: { evidence_id: true } }), (r) => r.evidence_id);
    case "statement":
      return pick(await db.statements.findMany({ where: { AND: [visibleStatements(s), { persons: visiblePersons(s) }, { statement_id: { in: ids } }] }, select: { statement_id: true } }), (r) => r.statement_id);
    case "report":
      return pick(await db.police_reports.findMany({ where: { AND: [visibleReports(s), { report_id: { in: ids } }] }, select: { report_id: true } }), (r) => r.report_id);
    case "observation":
      return pick(await db.police_observations.findMany({ where: { AND: [visibleObservations(s), { observation_id: { in: ids } }] }, select: { observation_id: true } }), (r) => r.observation_id);
    case "timeline_event":
      return pick(await db.timeline_events.findMany({ where: { progress_id: s.progressId, event_id: { in: ids } }, select: { event_id: true } }), (r) => r.event_id);
  }
}

const nodeSelect = {
  node_id: true, person_id: true, evidence_id: true, statement_id: true, report_id: true, observation_id: true,
  timeline_event_id: true, note_label: true, pos_x: true, pos_y: true, color: true,
} as const;
type NodeRow = Prisma.board_nodesGetPayload<{ select: typeof nodeSelect }>;

function refOf(n: NodeRow): { kind: RefKind; ref: bigint } | null {
  for (const kind of Object.keys(column) as RefKind[]) {
    const v = n[column[kind]];
    if (v !== null) return { kind, ref: v };
  }
  return null;            // a sticky note
}

interface Label { title: string; subtitle: string; thumbnail_url: string | null; meta?: Record<string, string | null> }

/** titles, subtitles and pictures of the records on the board, read now with the visibility checks */
async function labelsFor(s: PlayerScope, rows: NodeRow[]): Promise<Map<string, Label>> {
  const ids = (k: RefKind) => rows.map(refOf).filter((r) => r?.kind === k).map((r) => r!.ref);
  const out = new Map<string, Label>();
  const [people, evidence, statements, reports, observations, events] = await Promise.all([
    ids("person").length ? prisma.persons.findMany({
      where: { AND: [visiblePersons(s), { person_id: { in: ids("person") } }] },
      select: { person_id: true, full_name: true, person_role: true, status_label: true, photo_url: true },
    }) : [],
    ids("evidence").length ? prisma.evidence_items.findMany({
      where: { AND: [evidenceWhere(s), { evidence_id: { in: ids("evidence") } }] },
      select: {
        evidence_id: true, code: true, title: true, origin_type: true, media_type: true, source: true, file_url: true, thumbnail_url: true,
        findings_findings_evidence_id_progress_idToevidence_items: { select: { display_code: true, created_via: true, crop_url: true } },
      },
    }) : [],
    ids("statement").length ? prisma.statements.findMany({
      where: { AND: [visibleStatements(s), { persons: visiblePersons(s) }, { statement_id: { in: ids("statement") } }] },
      select: { statement_id: true, title: true, statement_type: true, persons: { select: { full_name: true } } },
    }) : [],
    ids("report").length ? prisma.police_reports.findMany({
      where: { AND: [visibleReports(s), { report_id: { in: ids("report") } }] }, select: { report_id: true, title: true, author: true, report_type: true },
    }) : [],
    ids("observation").length ? prisma.police_observations.findMany({
      where: { AND: [visibleObservations(s), { observation_id: { in: ids("observation") } }] }, select: { observation_id: true, location: true, description: true },
    }) : [],
    ids("timeline_event").length ? prisma.timeline_events.findMany({
      where: { progress_id: s.progressId, event_id: { in: ids("timeline_event") } }, select: { event_id: true, title: true, event_time: true, claim_status: true },
    }) : [],
  ]);
  for (const p of people)
    out.set(`person:${p.person_id}`, { title: p.full_name, subtitle: p.status_label ?? p.person_role, thumbnail_url: fileUrl(p.photo_url) });
  for (const e of evidence) {
    const f = e.findings_findings_evidence_id_progress_idToevidence_items;
    const code = e.code ?? f?.display_code;
    const picture = e.thumbnail_url ?? f?.crop_url ?? (["image", "document"].includes(e.media_type) ? e.file_url : null);
    out.set(`evidence:${e.evidence_id}`, {
      title: code ? `${code}: ${e.title}` : e.title,
      subtitle: e.origin_type === "police" ? e.source ?? "Police Material" : "Investigator Finding",
      thumbnail_url: fileUrl(picture),
      meta: { origin: e.origin_type, media_type: e.media_type, created_via: f?.created_via ?? null },
    });
  }
  for (const st of statements)
    out.set(`statement:${st.statement_id}`, { title: `Statement: ${st.persons.full_name}${st.title ? ` (${st.title})` : ""}`, subtitle: `Statement (${st.statement_type})`, thumbnail_url: null });
  for (const r of reports)
    out.set(`report:${r.report_id}`, { title: r.title, subtitle: `Official Report${r.author ? ` · ${r.author}` : ""}`, thumbnail_url: null });
  for (const o of observations)
    out.set(`observation:${o.observation_id}`, { title: `${o.location ? `${o.location}: ` : ""}${o.description.slice(0, 80)}`, subtitle: "Police Observation", thumbnail_url: null });
  for (const t of events)
    out.set(`timeline_event:${t.event_id}`, { title: t.title, subtitle: `Timeline Event (${t.claim_status})`, thumbnail_url: null, meta: { event_time: t.event_time.toISOString() } });
  return out;
}

interface PlayerNode {
  node_id: string;
  x: number;
  y: number;
  color: string | null;
  kind: RefKind | "note";
  ref_id: string | null;
  title: string;
  subtitle: string;
  thumbnail_url: string | null;
  meta: Record<string, string | null> | null;
}

async function readBoard(s: PlayerScope) {
  const [rows, conns] = await Promise.all([
    prisma.board_nodes.findMany({ where: { progress_id: s.progressId }, select: nodeSelect, orderBy: { node_id: "asc" } }),
    prisma.board_connections.findMany({
      where: { progress_id: s.progressId },
      select: { connection_id: true, from_node_id: true, to_node_id: true, relation_type: true, custom_label: true },
      orderBy: { connection_id: "asc" },
    }),
  ]);
  const labels = await labelsFor(s, rows);
  const nodes = rows.flatMap((n): PlayerNode[] => {
    const ref = refOf(n);
    const base = { node_id: id(n.node_id), x: num(n.pos_x), y: num(n.pos_y), color: n.color };
    if (!ref) return [{ ...base, kind: "note" as const, ref_id: null, title: n.note_label!, subtitle: "Sticky note (your own text)", thumbnail_url: null, meta: null }];
    const label = labels.get(`${ref.kind}:${ref.ref}`);
    // a record that is not visible any more is left out: its title would tell what it is
    return label ? [{ ...base, kind: ref.kind, ref_id: id(ref.ref), title: label.title, subtitle: label.subtitle, thumbnail_url: label.thumbnail_url, meta: label.meta ?? null }] : [];
  });
  const shown = new Set(nodes.map((n) => n.node_id));
  return {
    nodes,
    connections: conns
      .filter((c) => shown.has(id(c.from_node_id)) && shown.has(id(c.to_node_id)))
      .map((c) => ({ connection_id: id(c.connection_id), from_node_id: id(c.from_node_id), to_node_id: id(c.to_node_id), relation_type: c.relation_type, custom_label: c.custom_label })),
  };
}

/** the player's node or 404 (never another player's) */
async function ownNode(db: Db, s: PlayerScope, nodeId: bigint) {
  if (typeof nodeId !== "bigint") throw new Error("board: nodeId is not a bigint");
  const node = await db.board_nodes.findFirst({ where: { node_id: nodeId, progress_id: s.progressId }, select: nodeSelect });
  if (!node) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  return node;
}

// one add at a time per player, so the "already on the board?" check holds
async function lockPlayer(tx: Prisma.TransactionClient, s: PlayerScope) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${s.progressId})`;
}

/* ============================================================== endpoints */

/** GET /api/cases/:caseId/board */
export async function getBoard(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  return readBoard(s);
}

/** POST /api/cases/:caseId/board/nodes — the same record (or sticky text) twice returns the existing node */
export async function addNode(userId: bigint, caseId: bigint, input: AddNodeInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const { nodeId, created } = await prisma.$transaction(async (tx) => {
    await lockPlayer(tx, s);
    const where: Prisma.board_nodesWhereInput = input.kind === "note"
      ? { progress_id: s.progressId, note_label: input.label }
      : { progress_id: s.progressId, [column[input.kind]]: input.ref_id };
    if (input.kind !== "note") {
      const ok = await visibleIds(tx, s, input.kind, [input.ref_id]);
      if (!ok.has(id(input.ref_id))) throw new HttpError(404, "This record cannot be put on the board", "REF_NOT_FOUND");
    }
    const existing = await tx.board_nodes.findFirst({ where, select: { node_id: true } });
    if (existing) return { nodeId: existing.node_id, created: false };
    // a new node goes next to the others unless a place is given
    const count = await tx.board_nodes.count({ where: { progress_id: s.progressId } });
    const node = await tx.board_nodes.create({
      data: {
        progress_id: s.progressId,
        ...(input.kind === "note" ? { note_label: input.label } : { [column[input.kind]]: input.ref_id }),
        pos_x: input.x ?? 220 + ((count * 140) % 560),
        pos_y: input.y ?? 140 + ((count * 95) % 340),
      },
      select: { node_id: true },
    });
    return { nodeId: node.node_id, created: true };
  });
  const board = await readBoard(s);
  return { node: board.nodes.find((n) => n.node_id === id(nodeId))!, created };
}

/** PATCH /api/cases/:caseId/board/nodes/:nodeId — the place after a drag */
export async function moveNode(userId: bigint, caseId: bigint, nodeId: bigint, x: number, y: number) {
  const s = await requirePlayerProgress(userId, caseId);
  const r = await prisma.board_nodes.updateMany({ where: { node_id: nodeId, progress_id: s.progressId }, data: { pos_x: x, pos_y: y } });
  if (r.count === 0) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  return { node_id: id(nodeId), x, y };
}

/** DELETE /api/cases/:caseId/board/nodes/:nodeId — its connections go with it */
export async function removeNode(userId: bigint, caseId: bigint, nodeId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const r = await prisma.board_nodes.deleteMany({ where: { node_id: nodeId, progress_id: s.progressId } });
  if (r.count === 0) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
}

/** POST /api/cases/:caseId/board/connections — one per pair of nodes; a second one replaces it */
export async function addConnection(userId: bigint, caseId: bigint, input: AddConnectionInput) {
  const s = await requirePlayerProgress(userId, caseId);
  const label = input.relation_type === "custom" ? input.custom_label! : null;
  const { connectionId, created } = await prisma.$transaction(async (tx) => {
    await lockPlayer(tx, s);
    await ownNode(tx, s, input.from_node_id);
    await ownNode(tx, s, input.to_node_id);
    const existing = await tx.board_connections.findFirst({
      where: {
        progress_id: s.progressId,
        OR: [
          { from_node_id: input.from_node_id, to_node_id: input.to_node_id },
          { from_node_id: input.to_node_id, to_node_id: input.from_node_id },
        ],
      },
      select: { connection_id: true, from_node_id: true, to_node_id: true },
    });
    if (existing) {
      if (existing.from_node_id === input.from_node_id) {
        // same direction: only the type changes
        await tx.board_connections.update({ where: { connection_id: existing.connection_id }, data: { relation_type: input.relation_type, custom_label: label } });
        return { connectionId: existing.connection_id, created: false };
      }
      // the other direction (from/to never change in the database): replace it
      await tx.board_connections.delete({ where: { connection_id: existing.connection_id } });
    }
    const c = await tx.board_connections.create({
      data: { progress_id: s.progressId, from_node_id: input.from_node_id, to_node_id: input.to_node_id, relation_type: input.relation_type, custom_label: label },
      select: { connection_id: true },
    });
    return { connectionId: c.connection_id, created: !existing };
  });
  const c = await prisma.board_connections.findUniqueOrThrow({
    where: { connection_id: connectionId },
    select: { connection_id: true, from_node_id: true, to_node_id: true, relation_type: true, custom_label: true },
  });
  return {
    connection: { connection_id: id(c.connection_id), from_node_id: id(c.from_node_id), to_node_id: id(c.to_node_id), relation_type: c.relation_type, custom_label: c.custom_label },
    created,
  };
}

/** DELETE /api/cases/:caseId/board/connections/:connectionId */
export async function removeConnection(userId: bigint, caseId: bigint, connectionId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const r = await prisma.board_connections.deleteMany({ where: { connection_id: connectionId, progress_id: s.progressId } });
  if (r.count === 0) throw new HttpError(404, "Connection not found", "CONNECTION_NOT_FOUND");
}
