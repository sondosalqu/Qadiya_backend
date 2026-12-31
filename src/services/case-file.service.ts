import type { Prisma } from "../generated/prisma/client.js";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { MEDIA_PREFIX, toPublicUrl } from "./storage.service.js";
import { signFileLink } from "../utils/signedFiles.js";
import {
  requirePlayerProgress, visibleConnections, visibleEvidence, visibleObservations,
  visiblePersons, visiblePosts, visibleReports, visibleStatements, type PlayerScope,
} from "./player-access.service.js";

/* =====================================================================
   The case file a player reads: summary, reports, observations, people,
   statements, social posts.

   Rules (see player-access.service.ts):
   - Every query filters hidden rows in the database (visibleX). A row that is
     hidden for this player is never read.
   - Every query has a `select` of the fields a player may see. Never sent:
     personality_prompt, speaking_style, character_knowledge (for the AI),
     anything of solution_* / clues / unlock_rules (the solution and the rules).
   - Content that points to a person (a statement, a post, a tag, a
     connection) is shown only if that person is visible too, so it never
     reveals a hidden person.
   ===================================================================== */

// "/media/<uuid>.jpg" (case media step) is served under /media; anything else goes through toPublicUrl.
// TODO stage 5: one storage scheme, then toPublicUrl alone.
// Signed (utils/signedFiles.ts): every caller passes a link of an item the visibility filters
// above already let through for this player, so a signed link is never sent for a locked item.
export function fileUrl(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const link = stored.startsWith(MEDIA_PREFIX) ? `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}${stored}` : toPublicUrl(stored);
  return signFileLink(link);
}

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const id = (v: bigint) => v.toString();

/* ---------------------------------------------------------------- persons */

const personSelect = {
  person_id: true, code: true, full_name: true, person_role: true, status_label: true,
  relation_to_victim: true, age: true, occupation: true, bio: true, stated_alibi: true,
  photo_url: true, is_interrogable: true, display_order: true,
} as const;

type PersonRow = Prisma.personsGetPayload<{ select: typeof personSelect }>;

async function interviewedIds(s: PlayerScope, personIds: bigint[]): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  const rows = await prisma.interview_sessions.findMany({
    where: { progress_id: s.progressId, person_id: { in: personIds } },
    select: { person_id: true },
  });
  return new Set(rows.map((r) => id(r.person_id)));
}

async function appearances(personIds: bigint[]): Promise<Map<string, Record<string, unknown>>> {
  if (personIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ person_id: bigint; appearance: unknown }[]>`
    SELECT person_id, to_jsonb(p) -> 'appearance' AS appearance FROM persons p WHERE person_id = ANY(${personIds}::bigint[])`;
  const out = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const a = r.appearance;
    if (a && typeof a === "object" && !Array.isArray(a)) out.set(id(r.person_id), a as Record<string, unknown>);
  }
  return out;
}

function toPlayerPerson(p: PersonRow, interviewed: Set<string>, looks = new Map<string, Record<string, unknown>>()) {
  return {
    person_id: id(p.person_id),
    code: p.code,
    full_name: p.full_name,
    role: p.person_role,
    status_label: p.status_label,
    relation_to_victim: p.relation_to_victim,
    age: p.age,
    occupation: p.occupation,
    bio: p.bio,
    stated_alibi: p.stated_alibi,
    photo_url: fileUrl(p.photo_url),
    appearance: looks.get(id(p.person_id)) ?? null,
    is_interrogable: p.is_interrogable,
    interview_started: interviewed.has(id(p.person_id)),
  };
}

/* ------------------------------------------------------------- statements */

const statementSelect = {
  statement_id: true, person_id: true, statement_type: true, title: true, statement_text: true,
  recorded_at: true, source: true,
  persons: { select: { full_name: true, person_role: true } },
} as const;

function statementsWhere(s: PlayerScope, personId?: bigint) {
  return {
    AND: [
      visibleStatements(s),
      { persons: visiblePersons(s) },                    // its author is visible too
      ...(personId === undefined ? [] : [{ person_id: personId }]),
    ],
  };
}

type StatementRow = Prisma.statementsGetPayload<{ select: typeof statementSelect }>;

function toPlayerStatement(st: StatementRow) {
  return {
    statement_id: id(st.statement_id),
    person_id: id(st.person_id),
    person_name: st.persons.full_name,
    person_role: st.persons.person_role,
    type: st.statement_type,
    title: st.title,
    text: st.statement_text,
    recorded_at: iso(st.recorded_at),
    source: st.source,
  };
}

/* ============================================================== endpoints */

/** GET /api/cases/:caseId/file — summary, official reports, police observations */
export async function getCaseFile(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);

  const c = await prisma.cases.findUniqueOrThrow({
    where: { case_id: s.caseId },
    select: {
      case_id: true, case_number: true, title: true, short_description: true, case_type: true,
      priority: true, incident_at: true, incident_location: true, victim_person_id: true,
      summary_text: true, official_status: true, initial_brief: true, cover_image_url: true,
    },
  });

  const [reports, observations, victim] = await Promise.all([
    prisma.police_reports.findMany({
      where: visibleReports(s),
      select: { report_id: true, report_type: true, title: true, author: true, source: true, report_date: true, content: true },
      orderBy: [{ display_order: "asc" }, { report_id: "asc" }],
    }),
    prisma.police_observations.findMany({
      where: visibleObservations(s),
      select: { observation_id: true, location: true, description: true, source: true, logged_at: true, related_evidence_id: true },
      orderBy: [{ display_order: "asc" }, { observation_id: "asc" }],
    }),
    // the victim only if the victim is visible
    c.victim_person_id === null ? null : prisma.persons.findFirst({
      where: { AND: [visiblePersons(s), { person_id: c.victim_person_id }] },
      select: { person_id: true },
    }),
  ]);

  // an observation may name an exhibit: only if that exhibit is visible
  const referenced = [...new Set(observations.map((o) => o.related_evidence_id).filter((v): v is bigint => v !== null))];
  const shownEvidence = referenced.length === 0 ? new Set<string>() : new Set(
    (await prisma.evidence_items.findMany({
      where: { AND: [visibleEvidence(s), { evidence_id: { in: referenced } }] },
      select: { evidence_id: true },
    })).map((e) => id(e.evidence_id)),
  );

  return {
    case: {
      case_id: id(c.case_id),
      case_number: c.case_number,
      title: c.title,
      short_description: c.short_description,
      case_type: c.case_type,
      priority: c.priority,
      incident_at: iso(c.incident_at),
      incident_location: c.incident_location,
      victim_person_id: victim ? id(victim.person_id) : null,
      summary_text: c.summary_text,
      official_status: c.official_status,
      initial_brief: c.initial_brief,
      cover_image_url: fileUrl(c.cover_image_url),
    },
    reports: reports.map((r) => ({
      report_id: id(r.report_id),
      type: r.report_type,
      title: r.title,
      author: r.author,
      source: r.source,
      report_date: iso(r.report_date),
      content: r.content,
    })),
    observations: observations.map((o) => ({
      observation_id: id(o.observation_id),
      location: o.location,
      description: o.description,
      source: o.source,
      logged_at: iso(o.logged_at),
      related_evidence_id: o.related_evidence_id !== null && shownEvidence.has(id(o.related_evidence_id))
        ? id(o.related_evidence_id) : null,
    })),
  };
}

/** GET /api/cases/:caseId/people */
export async function listPeople(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const people = await prisma.persons.findMany({
    where: visiblePersons(s),
    select: personSelect,
    orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
  });
  const ids = people.map((p) => p.person_id);
  const [interviewed, looks] = await Promise.all([interviewedIds(s, ids), appearances(ids)]);
  return { people: people.map((p) => toPlayerPerson(p, interviewed, looks)) };
}

/** GET /api/cases/:caseId/people/:personId — profile, connections, statements. A hidden person is 404, like a missing one. */
export async function getPerson(userId: bigint, caseId: bigint, personId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  if (typeof personId !== "bigint") throw new Error("getPerson: personId is not a bigint");

  const p = await prisma.persons.findFirst({
    where: { AND: [visiblePersons(s), { person_id: personId }] },
    select: personSelect,
  });
  if (!p) throw new HttpError(404, "Person not found", "PERSON_NOT_FOUND");

  const [connections, statements, interviewed, looks] = await Promise.all([
    // the connection is visible AND both people are visible
    prisma.person_connections.findMany({
      where: {
        AND: [
          visibleConnections(s),
          { OR: [{ person_a_id: personId }, { person_b_id: personId }] },
          { persons_person_connections_person_a_idTopersons: visiblePersons(s) },
          { persons_person_connections_person_b_idTopersons: visiblePersons(s) },
        ],
      },
      select: {
        connection_id: true, person_a_id: true, person_b_id: true, relation_label: true, description: true,
        persons_person_connections_person_a_idTopersons: { select: { full_name: true } },
        persons_person_connections_person_b_idTopersons: { select: { full_name: true } },
      },
      orderBy: { connection_id: "asc" },
    }),
    prisma.statements.findMany({
      where: statementsWhere(s, personId),
      select: statementSelect,
      orderBy: [{ display_order: "asc" }, { statement_id: "asc" }],
    }),
    interviewedIds(s, [personId]),
    appearances([personId]),
  ]);

  return {
    person: {
      ...toPlayerPerson(p, interviewed, looks),
      connections: connections.map((c) => {
        const aIsHim = c.person_a_id === personId;
        return {
          connection_id: id(c.connection_id),
          other_person_id: id(aIsHim ? c.person_b_id : c.person_a_id),
          other_person_name: aIsHim
            ? c.persons_person_connections_person_b_idTopersons.full_name
            : c.persons_person_connections_person_a_idTopersons.full_name,
          relation_label: c.relation_label,
          description: c.description,
        };
      }),
      statements: statements.map(toPlayerStatement),
    },
  };
}

/** GET /api/cases/:caseId/statements */
export async function listStatements(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const rows = await prisma.statements.findMany({
    where: statementsWhere(s),
    select: statementSelect,
    orderBy: [{ display_order: "asc" }, { statement_id: "asc" }],
  });
  return { statements: rows.map(toPlayerStatement) };
}

/** GET /api/cases/:caseId/social — visible posts of visible people; tags only of visible people */
export async function listSocialPosts(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const rows = await prisma.social_posts.findMany({
    where: { AND: [visiblePosts(s), { persons: visiblePersons(s) }] },
    select: {
      post_id: true, person_id: true, platform: true, image_url: true, caption: true, posted_at: true, location: true,
      persons: { select: { full_name: true, photo_url: true } },
      social_post_tags: {
        where: { persons: visiblePersons(s) },
        select: { persons: { select: { person_id: true, full_name: true } } },
      },
    },
    orderBy: [{ posted_at: "asc" }, { post_id: "asc" }],
  });

  return {
    posts: rows.map((p) => ({
      post_id: id(p.post_id),
      person_id: id(p.person_id),
      person_name: p.persons.full_name,
      person_photo_url: fileUrl(p.persons.photo_url),
      platform: p.platform,
      image_url: fileUrl(p.image_url),
      caption: p.caption,
      posted_at: iso(p.posted_at),
      location: p.location,
      tagged: p.social_post_tags.map((t) => ({ person_id: id(t.persons.person_id), full_name: t.persons.full_name })),
    })),
  };
}
