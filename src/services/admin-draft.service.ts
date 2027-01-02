import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";

/* =====================================================================
   Going back to a saved case (admin only, read only): the list of the drafts, the Case File as it is
   in the database, and — on its own — the solution (Part C).

   The review of the Word file cannot be rebuilt from here: what the import listed as NOT SAVED is not
   in the database. Part C is only in getSolution: not in the list, and not in getCaseFile.
   Media, regions, game rules, characters and the publish check have their own routes.
   ===================================================================== */

const str = (id: bigint | null) => (id === null ? null : String(id));

// ---------- the list ----------
export async function listDrafts() {
  const rows = await prisma.cases.findMany({
    where: { publish_status: "draft" },
    orderBy: [{ updated_at: "desc" }, { case_id: "desc" }],
    select: { case_id: true, case_number: true, title: true, created_at: true, updated_at: true, users: { select: { full_name: true } } },
  });
  return rows.map((c) => ({
    case_id: String(c.case_id), case_number: c.case_number, title: c.title,
    created_by: c.users.full_name, created_at: c.created_at, updated_at: c.updated_at,
  }));
}

// ---------- the Case File (Parts A and B) ----------
export async function getCaseFile(caseId: bigint) {
  const c = await prisma.cases.findUnique({
    where: { case_id: caseId },
    select: {
      case_id: true, case_number: true, title: true, case_type: true, case_status: true, priority: true, incident_at: true, incident_location: true,
      official_status: true, short_description: true, summary_text: true, initial_brief: true, victim_person_id: true,
      publish_status: true, created_at: true, updated_at: true, users: { select: { full_name: true } },
      // no personality or way of speaking: they come from Part C and belong to the Characters step
      persons_persons_case_idTocases: {
        orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
        select: { person_id: true, code: true, full_name: true, person_role: true, status_label: true, relation_to_victim: true, age: true,
                  occupation: true, bio: true, stated_alibi: true, is_interrogable: true, is_hidden_initially: true },
      },
      person_connections: {
        orderBy: { connection_id: "asc" },
        select: { connection_id: true, person_a_id: true, person_b_id: true, relation_label: true, description: true, is_hidden_initially: true },
      },
      evidence_items: {
        where: { origin_type: "police" },             // never what a player collected
        orderBy: [{ display_order: "asc" }, { evidence_id: "asc" }],
        select: { evidence_id: true, code: true, title: true, media_type: true, description: true, source: true, status: true, associated_person_id: true,
                  collected_at: true, collected_location: true, is_hidden_initially: true,
                  clues_evidence_items_container_clue_idToclues: { select: { code: true } } },
      },
      crime_scenes: {
        orderBy: [{ display_order: "asc" }, { scene_id: "asc" }],
        select: { scene_id: true, code: true, title: true, description: true, is_hidden_initially: true },
      },
      statements: {
        orderBy: [{ display_order: "asc" }, { statement_id: "asc" }],
        select: { statement_id: true, person_id: true, statement_type: true, title: true, statement_text: true, recorded_at: true, source: true, is_hidden_initially: true },
      },
      police_reports: {
        orderBy: [{ display_order: "asc" }, { report_id: "asc" }],
        select: { report_id: true, report_type: true, title: true, author: true, source: true, report_date: true, content: true, is_hidden_initially: true },
      },
      police_observations: {
        orderBy: [{ display_order: "asc" }, { observation_id: "asc" }],
        select: { observation_id: true, location: true, description: true, source: true, logged_at: true, is_hidden_initially: true,
                  evidence_items: { select: { code: true, title: true } } },
      },
      social_posts: {
        orderBy: { post_id: "asc" },
        select: { post_id: true, code: true, person_id: true, platform: true, caption: true, posted_at: true, location: true, is_hidden_initially: true,
                  social_post_tags: { select: { person_id: true } } },
      },
    },
  });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");

  const names = new Map(c.persons_persons_case_idTocases.map((p) => [p.person_id, p.code ? `${p.code} ${p.full_name}` : p.full_name]));
  const name = (id: bigint | null) => (id === null ? null : names.get(id) ?? null);
  return {
    case: {
      case_id: String(c.case_id), case_number: c.case_number, title: c.title, case_type: c.case_type, case_status: c.case_status, priority: c.priority,
      incident_at: c.incident_at, incident_location: c.incident_location, official_status: c.official_status, victim: name(c.victim_person_id),
      short_description: c.short_description, summary_text: c.summary_text, initial_brief: c.initial_brief,
      publish_status: c.publish_status, editable: c.publish_status === "draft",
      created_by: c.users.full_name, created_at: c.created_at, updated_at: c.updated_at,
    },
    persons: c.persons_persons_case_idTocases.map(({ person_id, is_hidden_initially, is_interrogable, ...p }) =>
      ({ id: String(person_id), ...p, is_victim: person_id === c.victim_person_id, interrogable: is_interrogable, hidden: is_hidden_initially })),
    connections: c.person_connections.map((r) => ({
      id: String(r.connection_id), person_a: name(r.person_a_id), person_b: name(r.person_b_id), label: r.relation_label,
      description: r.description, hidden: r.is_hidden_initially })),
    evidence: c.evidence_items.map(({ evidence_id, associated_person_id, is_hidden_initially, clues_evidence_items_container_clue_idToclues: box, ...e }) =>
      ({ id: String(evidence_id), ...e, associated_person: name(associated_person_id), found_in: box?.code ?? null, hidden: is_hidden_initially })),
    scenes: c.crime_scenes.map(({ scene_id, is_hidden_initially, ...s }) => ({ id: String(scene_id), ...s, hidden: is_hidden_initially })),
    statements: c.statements.map(({ statement_id, person_id, is_hidden_initially, ...s }) =>
      ({ id: String(statement_id), person: name(person_id), ...s, hidden: is_hidden_initially })),
    reports: c.police_reports.map(({ report_id, is_hidden_initially, ...r }) => ({ id: String(report_id), ...r, hidden: is_hidden_initially })),
    observations: c.police_observations.map(({ observation_id, is_hidden_initially, evidence_items: e, ...o }) =>
      ({ id: String(observation_id), ...o, evidence: e && (e.code ? `${e.code} ${e.title}` : e.title), hidden: is_hidden_initially })),
    posts: c.social_posts.map(({ post_id, person_id, is_hidden_initially, social_post_tags, ...p }) =>
      ({ id: String(post_id), author: name(person_id), ...p, tagged: social_post_tags.map((t) => name(t.person_id)), hidden: is_hidden_initially })),
  };
}

// ---------- the solution (Part C) ----------
export async function getSolution(caseId: bigint) {
  const c = await prisma.cases.findUnique({
    where: { case_id: caseId },
    select: {
      case_solutions: { select: { solution_narrative: true, w_people: true, w_evidence: true, w_timeline: true, w_relationships: true, w_efficiency: true } },
      // the clues were made from the solution: their titles can name what it proves
      clues: { orderBy: { code: "asc" }, select: { clue_id: true, code: true, title: true, description: true } },
    },
  });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  const where = { case_id: caseId };
  const person = { select: { person_id: true, code: true, full_name: true } };
  const clue = { select: { code: true, title: true } };
  const [culprits, marked, timeline, relationships] = await Promise.all([
    prisma.solution_culprits.findMany({ where, orderBy: { person_id: "asc" }, select: { persons: person } }),
    prisma.solution_clues.findMany({ where, select: { clue_id: true, importance: true } }),
    prisma.solution_timeline.findMany({ where, orderBy: { seq: "asc" }, select: {
      seq: true, title: true, occurred_at: true, clues: clue, evidence_items: { select: { code: true, title: true } },
      statements: { select: { title: true, persons: { select: { full_name: true } } } } } }),
    prisma.solution_relationships.findMany({ where, orderBy: { sol_rel_id: "asc" }, select: {
      sol_rel_id: true, relation_type: true,
      persons_solution_relationships_from_person_idTopersons: person, persons_solution_relationships_to_person_idTopersons: person,
      clues_solution_relationships_from_clue_idToclues: clue, clues_solution_relationships_to_clue_idToclues: clue } }),
  ]);
  const importance = new Map(marked.map((m) => [m.clue_id, m.importance]));
  const coded = (x: { code: string | null; title: string } | null) => x && (x.code ? `${x.code} ${x.title}` : x.title);
  const named = (x: { code: string | null; full_name: string } | null) => x && (x.code ? `${x.code} ${x.full_name}` : x.full_name);
  const s = c.case_solutions;
  return {
    case_id: String(caseId),
    solution: s && {
      narrative: s.solution_narrative,
      weights: { people: Number(s.w_people), evidence: Number(s.w_evidence), timeline: Number(s.w_timeline), relationships: Number(s.w_relationships), efficiency: Number(s.w_efficiency) },
    },
    culprits: culprits.map(({ persons: p }) => ({ id: str(p.person_id), name: named(p) })),
    timeline: timeline.map((t) => ({
      seq: t.seq, title: t.title, occurred_at: t.occurred_at,
      established_by: coded(t.evidence_items) ?? coded(t.clues) ?? (t.statements && `${t.statements.title ?? "Statement"} (${t.statements.persons.full_name})`),
    })),
    relationships: relationships.map((r) => ({
      id: String(r.sol_rel_id), type: r.relation_type,
      from: named(r.persons_solution_relationships_from_person_idTopersons) ?? coded(r.clues_solution_relationships_from_clue_idToclues),
      to: named(r.persons_solution_relationships_to_person_idTopersons) ?? coded(r.clues_solution_relationships_to_clue_idToclues),
    })),
    clues: c.clues.map(({ clue_id, ...x }) => ({ id: String(clue_id), ...x, importance: importance.get(clue_id) ?? null })),
  };
}
