import { prisma } from "../../lib/prisma.js";
import { HttpError } from "../../utils/HttpError.js";
import { checkReachability } from "../reachability.service.js";
import type { Importance, Solution, SolutionEvent } from "./scoring.js";

/* =====================================================================
   PART C of one published case, read for scoring ONLY.

   Called by the submit step alone (conclusion.service). Nothing here may be used by an endpoint that
   answers before the conclusion is submitted. A published case cannot change (migration v4.9), so this
   is read before the submit transaction and stays true inside it.

   "Collectable" comes from the publish check (reachability.service): what a player can reach with what
   the game does today. A clue only the Forensic Lab gives is not collectable until that check says so,
   so it is never counted against the player.
   ===================================================================== */

export interface ClueFacts {
  /** clue id → the exhibits it is about */
  evidenceOf: Map<string, string[]>;
  /** "clue|evidence" when the clue has its own marked region on that exhibit */
  regionOn: Set<string>;
}

export interface FullSolution {
  solution: Solution;
  narrative: string;
  clueTitles: Map<string, string>;
  events: Map<string, { title: string; at: Date | null }>;
  relations: Map<string, { from: string; to: string; verb: string }>;
}

const s = (v: bigint) => v.toString();

/** Which exhibits each clue of the case is about. Not Part C: the finding matcher uses it before scoring. */
export async function loadClueFacts(caseId: bigint): Promise<ClueFacts> {
  const [clues, evidence, regions] = await Promise.all([
    prisma.clues.findMany({ where: { case_id: caseId }, select: { clue_id: true, code: true, evidence_id: true } }),
    prisma.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police" }, select: { evidence_id: true, code: true } }),
    prisma.image_regions.findMany({ where: { case_id: caseId, clue_id: { not: null }, evidence_id: { not: null } }, select: { clue_id: true, evidence_id: true } }),
  ]);
  const byCode = new Map(evidence.filter((e) => e.code).map((e) => [e.code!.replace(/-/g, "").toUpperCase(), s(e.evidence_id)]));
  const evidenceOf = new Map(clues.map((c): [string, string[]] => {
    if (c.evidence_id !== null) return [s(c.clue_id), [s(c.evidence_id)]];
    // a clue made of several exhibits has no evidence_id; the importer names them in its code: "CL-E04-E06"
    const codes = c.code.startsWith("CL-") ? c.code.slice(3).toUpperCase().split("-") : [];
    return [s(c.clue_id), codes.flatMap((x) => byCode.get(x) ?? [])];
  }));
  return { evidenceOf, regionOn: new Set(regions.map((r) => `${r.clue_id}|${r.evidence_id}`)) };
}

/**
 * The clues a finding stands for: the one it was matched with, and the clues about the exhibit it was saved
 * from (a file) or shows (an object of the scene linked to an exhibit). Saving a whole file of a device keeps no clue, so its source tells. When the clue has a marked region
 * on that exhibit, the player has to have found the region.
 */
export function cluesOfFinding(f: { clueId: string | null; exhibits: string[] }, facts: ClueFacts): string[] {
  const out = new Set<string>(f.clueId ? [f.clueId] : []);
  for (const src of f.exhibits) for (const [clue, about] of facts.evidenceOf)
    if (about.includes(src) && !facts.regionOn.has(`${clue}|${src}`)) out.add(clue);
  return [...out];
}

/* ---- who a true event is about: the table has no person, only its title ---- */
const TITLE = /^(?:(?:dr|mr|mrs|ms|prof|det|sgt|cpl|lt|capt|col|insp)\.?\s+)/i;
const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The people of an event, only when its title says who ACTS: "Omar Khatib strikes Rami Haddad" → both.
 * "Access data is altered ...", "The technician finds Noura", "Adel is struck" → [] and the person is not
 * graded, because the right answer may be someone the title does not name.
 */
export function peopleOfEvent(title: string, persons: { id: string; name: string }[]): string[] {
  const bare = (n: string) => n.replace(TITLE, "").trim();
  const last = (n: string) => bare(n).split(/\s+/).at(-1)!.toLowerCase();
  const names = persons.map((p) => {
    const alone = bare(p.name).includes(" ") && persons.filter((q) => last(q.name) === last(p.name)).length === 1;
    return { id: p.id, words: [bare(p.name), ...(alone ? [last(p.name)] : [])] };
  });
  const text = title.replace(TITLE, "").trim();
  const starts = names.some((n) => n.words.some((w) =>
    new RegExp(`^${escape(w)}(?!['’]s\\b)(?!\\s+(?:is|was|gets|got|has been)\\s)(?![\\p{L}])`, "iu").test(text)));
  if (!starts) return [];
  return names.filter((n) => n.words.some((w) => new RegExp(`(?<![\\p{L}])${escape(w)}(?![\\p{L}])`, "iu").test(text))).map((n) => n.id);
}

export async function hasSolution(caseId: bigint): Promise<boolean> {
  return (await prisma.solution_culprits.count({ where: { case_id: caseId } })) > 0;
}

export async function loadSolution(caseId: bigint, facts: ClueFacts): Promise<FullSolution> {
  const [sol, kase, persons, reach, files] = await Promise.all([
    prisma.case_solutions.findUnique({
      where: { case_id: caseId },
      select: {
        solution_narrative: true, w_people: true, w_evidence: true, w_timeline: true, w_relationships: true, w_efficiency: true,
        solution_culprits: { select: { person_id: true } },
        solution_clues: { select: { clue_id: true, importance: true, clues: { select: { title: true } } }, orderBy: { clue_id: "asc" } },
        solution_timeline: { select: { sol_event_id: true, seq: true, title: true, occurred_at: true, match_clue_id: true, match_statement_id: true, match_evidence_id: true }, orderBy: { seq: "asc" } },
        solution_relationships: { select: { sol_rel_id: true, relation_type: true, from_person_id: true, from_clue_id: true, to_person_id: true, to_clue_id: true }, orderBy: { sol_rel_id: "asc" } },
      },
    }),
    prisma.cases.findUniqueOrThrow({ where: { case_id: caseId }, select: { initial_points: true } }),
    prisma.persons.findMany({ where: { case_id: caseId }, select: { person_id: true, full_name: true } }),
    checkReachability(prisma, caseId),
    prisma.evidence_items.findMany({ where: { case_id: caseId, container_clue_id: { not: null } }, select: { evidence_id: true } }),
  ]);
  if (!sol || !sol.solution_culprits.length) throw new HttpError(409, "This case has no solution yet, so it cannot be concluded", "CASE_HAS_NO_SOLUTION");

  const reached = new Set<string>(reach.reachable.now), findable = new Set(reach.findableNow);
  const inDevice = new Set(files.map((f) => s(f.evidence_id)));
  /** a finding with this clue can be made: its region, or a whole file of an opened device */
  const collectable = (clue: string) => findable.has(clue)
    || (facts.evidenceOf.get(clue) ?? []).some((e) => inDevice.has(e) && reached.has(`evidence:${e}`) && !facts.regionOn.has(`${clue}|${e}`));
  /** something about this clue can stand on the board */
  const onBoard = (clue: string) => collectable(clue) || (facts.evidenceOf.get(clue) ?? []).some((e) => reached.has(`evidence:${e}`));

  const people = persons.map((p) => ({ id: s(p.person_id), name: p.full_name }));
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const clueTitles = new Map(sol.solution_clues.map((c) => [s(c.clue_id), c.clues.title]));

  const timeline = sol.solution_timeline.flatMap((t): SolutionEvent[] => {
    const [ref, available] = t.match_evidence_id !== null ? [`evidence:${t.match_evidence_id}`, reached.has(`evidence:${t.match_evidence_id}`)]
      : t.match_statement_id !== null ? [`statement:${t.match_statement_id}`, reached.has(`statement:${t.match_statement_id}`)]
      : t.match_clue_id !== null ? [`clue:${t.match_clue_id}`, collectable(s(t.match_clue_id))] : ["none", false];
    return [{ id: s(t.sol_event_id), title: t.title, seq: t.seq, at: t.occurred_at?.getTime() ?? null, ref, personIds: peopleOfEvent(t.title, people), available }];
  });
  const end = (person: bigint | null, clue: bigint | null) => (person !== null ? `person:${person}` : `clue:${clue}`);
  const standing = (ref: string) => (ref.startsWith("person:") ? reached.has(ref) : onBoard(ref.slice(5)));
  const relationships = sol.solution_relationships.map((r) => {
    const from = end(r.from_person_id, r.from_clue_id), to = end(r.to_person_id, r.to_clue_id);
    return { id: s(r.sol_rel_id), from, to, verb: r.relation_type, available: standing(from) && standing(to) };
  });
  const missing = relationships.flatMap((r) => [r.from, r.to]).filter((x) => x.startsWith("clue:") && !clueTitles.has(x.slice(5))).map((x) => BigInt(x.slice(5)));
  if (missing.length)
    for (const c of await prisma.clues.findMany({ where: { clue_id: { in: missing } }, select: { clue_id: true, title: true } })) clueTitles.set(s(c.clue_id), c.title);
  const label = (ref: string) => (ref.startsWith("person:") ? nameOf.get(ref.slice(7)) : clueTitles.get(ref.slice(5))) ?? "";

  return {
    solution: {
      weights: {
        people: sol.w_people.toNumber(), evidence: sol.w_evidence.toNumber(), timeline: sol.w_timeline.toNumber(),
        relationships: sol.w_relationships.toNumber(), efficiency: sol.w_efficiency.toNumber(),
      },
      culprits: sol.solution_culprits.map((c) => s(c.person_id)),
      clues: sol.solution_clues.map((c) => ({ id: s(c.clue_id), importance: c.importance as Importance, available: collectable(s(c.clue_id)) })),
      timeline, relationships, initialPoints: kase.initial_points,
    },
    narrative: sol.solution_narrative,
    clueTitles,
    events: new Map(sol.solution_timeline.map((t) => [s(t.sol_event_id), { title: t.title, at: t.occurred_at }])),
    relations: new Map(relationships.map((r) => [r.id, { from: label(r.from), to: label(r.to), verb: r.verb }])),
  };
}
