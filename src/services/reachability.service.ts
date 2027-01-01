import { prisma } from "../lib/prisma.js";
import type { Tx } from "./draft-guard.service.js";

/* =====================================================================
   Publish validation (Step 3.5): can a player reach every Part B item of a case?

   It plays the case the way the game code really works today, starting from what is visible
   (Part A) and adding what the player can reach, until nothing new is reachable:

     a scene the player sees           → its regions can be inspected / selected (findings)
     a container region on such a scene → the container opens (inspectPoint / unlockDevice)
                                           and its files can be opened
     a file inside an opened container → its regions can be selected (file_area, text, frames,
                                          enhance: loadDeviceFileForPlayer)
     a region with a clue on any of these → a finding with that clue can be made
     a clue_found rule                  → fires when its clue is found (a finding, or the container opened)
     a confront rule                    → fires when its person is visible and can be interviewed
                                          and a FINDING with its clue can be made (police evidence
                                          alone is not enough: Step 3.7 confronts with findings)
     visibility of linked records       → a statement / post shows with its author, a connection with
                                          both people (player-access.service, case-file.service)

     a comparison rule                 → its clue is found (and saved as a finding) when both its regions can be
                                          put on the Forensic Lab's table: a visible exhibit or post with an image,
                                          a file of an opened container, or a finding made on a scene (lab.service)

   Part C never reaches the player (the importer keeps it in solution_* only): it is not an item here;
   its critical clues (solution_clues.importance = 'critical') must be findable.

   It is a helper check, not a proof that the case can be solved. It never touches player data.
   ===================================================================== */

export type ItemKind = "person" | "evidence" | "statement" | "report" | "observation" | "post" | "scene" | "connection";
type Key = string;                                    // "evidence:12"
const key = (kind: ItemKind, id: string | bigint): Key => `${kind}:${id}`;

export interface GItem {
  kind: ItemKind; id: string; code: string | null; label: string; hidden: boolean;
  personIds?: string[];                               // statement / post: its author; connection: both people
  containerClueId?: string | null;                    // evidence inside a container (USB, laptop, diary, CCTV …)
  text?: string;                                      // what the player can read on it (to look for a password)
  comparable?: boolean;                               // evidence / post: has an image or a video, so the Lab can show it
}
export interface GPerson { id: string; interrogable: boolean; hasPersonality: boolean }
export interface GClue { id: string; code: string; container: "device" | "document" | "book" | "cctv" | null; password: string | null }
export interface GRegion { id: string; clueId: string | null; on: { kind: "scene" | "evidence" | "post"; id: string }; revealedText: string | null }
export interface GRule { id: string; type: "clue_found" | "confront"; clueId: string; personId: string | null; target: { kind: ItemKind; id: string } }
export interface GComparison { id: string; regionA: string; regionB: string; clueId: string }
export interface GKnowledge { id: string; personId: string; disclosure: string; revealClueId: string | null }
export interface CaseGraph {
  items: GItem[]; persons: GPerson[]; clues: GClue[]; regions: GRegion[]; rules: GRule[];
  comparisons: GComparison[]; criticalClueIds: string[]; knowledge: GKnowledge[];
}

export interface Finding { code: string; message: string; kind?: ItemKind | "clue" | "rule" | "comparison"; id?: string; item_code?: string | null; chain?: string[] }
export interface ReachabilityResult {
  problems: Finding[];
  warnings: Finding[];
  reachable: { now: Key[] };
  /** clue ids a FINDING can be made with (what a confront can present), the Lab's comparisons included */
  findableNow: string[];
}

interface State {
  revealed: Set<Key>;          // shown from the start or revealed by a fired rule (raw)
  visible: Set<Key>;           // what the player really sees (author / people / container rules applied)
  scenes: Set<string>;         // scenes the player can look at
  opened: Set<string>;         // containers opened (clue ids)
  files: Set<string>;          // evidence ids the player can open inside opened containers
  found: Set<string>;          // clues found (finding or container opened)
  findable: Set<string>;       // clues a FINDING can be made with
  fired: Set<string>;          // rule ids
}

/* ---------------------------------------------------------------- the play */
function play(g: CaseGraph): State {
  const persons = new Map(g.persons.map((p) => [p.id, p]));
  const clues = new Map(g.clues.map((c) => [c.id, c]));
  const comparable = new Set(g.items.filter((i) => i.comparable).map((i) => key(i.kind, i.id)));
  const s: State = {
    revealed: new Set(g.items.filter((i) => !i.hidden).map((i) => key(i.kind, i.id))),
    visible: new Set(), scenes: new Set(), opened: new Set(), files: new Set(), found: new Set(), findable: new Set(), fired: new Set(),
  };

  const isVisible = (i: GItem): boolean => {
    if (!s.revealed.has(key(i.kind, i.id))) return false;
    if (i.personIds?.some((p) => !s.revealed.has(key("person", p)))) return false;      // persons themselves have no links
    if (i.kind === "evidence" && i.containerClueId) return false;                         // a file is opened, not seen on the Evidence page
    return true;
  };
  /** a region the player can use to make a finding (lab: … or to compare in the Lab) */
  const usable = (r: GRegion, lab: boolean): boolean => {
    if (r.on.kind === "scene") return s.scenes.has(r.on.id);
    if (r.on.kind === "evidence") {
      if (s.files.has(r.on.id)) return true;
      return lab && comparable.has(key("evidence", r.on.id)) && s.visible.has(key("evidence", r.on.id));
    }
    return comparable.has(key("post", r.on.id)) && s.visible.has(key("post", r.on.id));          // a post's picture: saved as a finding, or compared
  };

  const region = new Map(g.regions.map((x) => [x.id, x]));
  for (let changed = true; changed;) {
    changed = false;
    const add = (set: Set<string>, v: string) => { if (!set.has(v)) { set.add(v); changed = true; } };

    for (const i of g.items) if (isVisible(i)) add(s.visible, key(i.kind, i.id));
    for (const i of g.items) if (i.kind === "scene" && s.visible.has(key("scene", i.id))) add(s.scenes, i.id);

    for (const r of g.regions) {
      if (!r.clueId || !usable(r, false)) continue;
      const c = clues.get(r.clueId);
      if (c?.container && r.on.kind === "scene") { add(s.opened, c.id); add(s.found, c.id); }   // inspect opens it
      add(s.findable, r.clueId);                                                                  // a finding can be saved there
      add(s.found, r.clueId);
    }
    for (const cmp of g.comparisons) {
      const a = region.get(cmp.regionA), b = region.get(cmp.regionB);
      if (a && b && usable(a, true) && usable(b, true)) { add(s.findable, cmp.clueId); add(s.found, cmp.clueId); }
    }
    for (const i of g.items) {
      if (i.kind !== "evidence" || !i.containerClueId || !s.opened.has(i.containerClueId)) continue;
      if (s.revealed.has(key("evidence", i.id))) add(s.files, i.id);                            // hidden files need their own rule
    }
    for (const r of g.rules) {
      const fires = r.type === "clue_found"
        ? s.found.has(r.clueId)
        : !!r.personId && s.visible.has(key("person", r.personId)) && !!persons.get(r.personId)?.interrogable && s.findable.has(r.clueId);
      if (fires) { add(s.fired, r.id); add(s.revealed, key(r.target.kind, r.target.id)); }
    }
  }
  return s;
}

/* ------------------------------------------------------------ the analysis */
const KIND_WORD: Record<ItemKind, string> = {
  person: "person", evidence: "evidence", statement: "statement", report: "report",
  observation: "observation", post: "post", scene: "scene", connection: "connection",
};

export function solveReachability(g: CaseGraph): ReachabilityResult {
  const now = play(g);
  const items = new Map(g.items.map((i) => [key(i.kind, i.id), i]));
  const clues = new Map(g.clues.map((c) => [c.id, c]));
  const persons = new Map(g.persons.map((p) => [p.id, p]));
  const name = (i: GItem) => `${KIND_WORD[i.kind]} ${i.code ? `${i.code} ` : ""}${i.label}`.trim();
  const clueName = (id: string) => clues.get(id)?.code ?? `clue #${id}`;
  const problems: Finding[] = [];
  const warnings: Finding[] = [];

  /** a region the player can select in today (a finding) */
  const usable = (s: State, r: GRegion) =>
    r.on.kind === "scene" ? s.scenes.has(r.on.id) : r.on.kind === "evidence" ? s.files.has(r.on.id) : s.visible.has(key("post", r.on.id));
  /** the player reaches the item when it is shown (or, for a file in a container, can be opened) */
  const reached = (s: State, i: GItem) => i.kind === "evidence" && i.containerClueId ? s.files.has(i.id) : s.visible.has(key(i.kind, i.id));
  const rulesFor = (i: GItem) => g.rules.filter((r) => r.target.kind === i.kind && r.target.id === i.id);

  /** why a rule never fires */
  const whyNot = (r: GRule): string => {
    if (r.type === "confront") {
      const p = r.personId ? persons.get(r.personId) : undefined;
      const pi = r.personId ? items.get(key("person", r.personId)) : undefined;
      if (!p || !pi) return "its person is not in the case";
      if (!p.interrogable) return `${pi.label} cannot be interviewed`;
      if (!now.visible.has(key("person", p.id))) return `${pi.label} is never shown to the player`;
      if (!now.findable.has(r.clueId)) return `no finding can be made with clue ${clueName(r.clueId)}${regionWhy(r.clueId)}`;
      return "it cannot fire";
    }
    return `clue ${clueName(r.clueId)} can never be found${regionWhy(r.clueId)}`;
  };
  const regionWhy = (clueId: string): string => {
    const rs = g.regions.filter((r) => r.clueId === clueId);
    if (!rs.length) return g.comparisons.some((c) => c.clueId === clueId) ? " (only a Lab comparison gives it, and its regions are not reachable)" : " (no region has this clue)";
    const where = [...new Set(rs.map((r) => {
      const i = items.get(key(r.on.kind === "scene" ? "scene" : r.on.kind, r.on.id));
      return i ? name(i) : `${r.on.kind} #${r.on.id}`;
    }))];
    return ` (its regions are on ${where.join(", ")}, which the player never reaches${rs.some((r) => r.on.kind !== "scene") ? " or cannot select in" : ""})`;
  };

  // ---- 1. every item must be reached now: Part B through a rule, never only through the Lab
  //         (a Part A record counts too: a file in a container that never opens, a statement whose author never shows)
  const unreached: GItem[] = [];
  for (const i of g.items) {
    if (reached(now, i)) continue;
    const fileOf = i.kind === "evidence" && i.containerClueId ? clues.get(i.containerClueId) : undefined;
    const what = `${i.hidden ? "hidden " : ""}${name(i)}`;
    const at = { kind: i.kind, id: i.id, item_code: i.code };
    if (i.hidden && !rulesFor(i).length) {
      problems.push({ code: "HIDDEN_WITHOUT_UNLOCK_RULE", ...at, message: `hidden ${name(i)} has no unlock rule that reveals it` });
    } else if (now.revealed.has(key(i.kind, i.id))) {
      // shown from the start or its rule fires, but the player still never gets it
      if (fileOf) problems.push({ code: "CONTAINER_NEVER_OPENED", ...at, message: `${what} is inside ${fileOf.code}, which the player can never open (no region of it on a scene the player sees)` });
      else problems.push({ code: "LINKED_PERSON_NEVER_VISIBLE", ...at,
        message: `${what} shows only with ${i.kind === "connection" ? "both its people" : "its author"}, who is never shown to the player` });
    } else {
      unreached.push(i);
    }
  }

  // ---- 2. circular rules among what is never reached; the rest is impossible (with the reason of each rule)
  const unreachedKeys = new Set(unreached.map((i) => key(i.kind, i.id)));
  const deps = new Map<Key, Set<Key>>();
  for (const i of unreached) {
    const d = new Set<Key>();
    for (const r of rulesFor(i)) {
      if (r.personId) d.add(key("person", r.personId));
      for (const reg of g.regions.filter((x) => x.clueId === r.clueId)) {
        d.add(key(reg.on.kind === "scene" ? "scene" : reg.on.kind, reg.on.id));
        const file = items.get(key("evidence", reg.on.id));
        if (reg.on.kind === "evidence" && file?.containerClueId)
          for (const cr of g.regions.filter((x) => x.clueId === file.containerClueId && x.on.kind === "scene")) d.add(key("scene", cr.on.id));
      }
    }
    for (const p of i.personIds ?? []) d.add(key("person", p));
    deps.set(key(i.kind, i.id), new Set([...d].filter((k) => unreachedKeys.has(k))));
  }
  const cycles = stronglyConnected(deps).filter((c) => c.length > 1 || deps.get(c[0])?.has(c[0]));
  const inCycle = new Map<Key, Key[]>();
  for (const c of cycles) for (const k of c) inCycle.set(k, c);
  for (const i of unreached) {
    const k = key(i.kind, i.id);
    const reasons = rulesFor(i).map((r) => `rule #${r.id} (${r.type}): ${whyNot(r)}`);
    const box = i.kind === "evidence" && i.containerClueId ? clues.get(i.containerClueId) : undefined;
    if (box && !now.opened.has(box.id)) reasons.push(`and it is inside ${box.code}, which never opens`);
    const cycle = inCycle.get(k);
    if (cycle) {
      const chain = cycle.map((c) => { const x = items.get(c)!; return x.code ?? x.label; });
      problems.push({ code: "CIRCULAR_UNLOCK", kind: i.kind, id: i.id, item_code: i.code, chain,
        message: `hidden ${name(i)} waits for itself: ${chain.join(" → ")} → ${chain[0]} (${reasons.join("; ")})` });
    } else {
      problems.push({ code: "UNREACHABLE", kind: i.kind, id: i.id, item_code: i.code, message: `hidden ${name(i)} can never be revealed: ${reasons.join("; ")}` });
    }
  }

  // ---- 3. the critical clues of the solution (Part C): a finding with each must be possible
  for (const id of g.criticalClueIds) {
    if (now.findable.has(id)) continue;
    problems.push({ code: "CRITICAL_CLUE_UNREACHABLE", kind: "clue", id, item_code: clueName(id), message: `critical clue ${clueName(id)} of the solution can never be found${regionWhy(id)}` });
  }

  // ---- 4. warnings: rules that never fire although their target is reached another way, containers, locks
  for (const r of g.rules) {
    if (now.fired.has(r.id)) continue;
    const t = items.get(key(r.target.kind, r.target.id));
    if (t && reached(now, t)) warnings.push({ code: "DEAD_RULE", kind: "rule", id: r.id, message: `rule #${r.id} (${r.type}) for ${name(t)} never fires: ${whyNot(r)}` });
  }
  // Lab pairs: one that can never work blocks the publish, one that leads nowhere is only said
  const regionOf = new Map(g.regions.map((r) => [r.id, r]));
  for (const c of g.comparisons) {
    const pair = [regionOf.get(c.regionA), regionOf.get(c.regionB)];
    const on = (r: GRegion) => items.get(key(r.on.kind, r.on.id));
    const at = { kind: "comparison" as const, id: c.id, item_code: clueName(c.clueId) };
    const where = pair.map((r) => { const i = r && on(r); return i ? name(i) : "a missing region"; }).join(" and ");
    const noFile = pair.filter((r) => r && r.on.kind !== "scene" && !on(r)?.comparable);
    if (pair.some((r) => !r) || noFile.length) {
      problems.push({ code: "COMPARISON_WITHOUT_PICTURE", ...at, message: `the Lab comparison of ${where} can never be made: ${noFile.map((r) => { const i = on(r!); return i ? name(i) : "a region"; }).join(" and ") || "a region"} has no picture or video` });
      continue;
    }
    const out = pair.filter((r) => {
      const i = on(r!);
      return !i || !reached(now, i);
    });
    if (out.length)
      problems.push({ code: "COMPARISON_UNREACHABLE", ...at, message: `the Lab comparison of ${where} can never be made: the player never reaches ${out.map((r) => { const i = on(r!); return i ? name(i) : "it"; }).join(" and ")}` });
    const useful = g.rules.some((r) => r.clueId === c.clueId) || g.criticalClueIds.includes(c.clueId) || g.knowledge.some((k) => k.revealClueId === c.clueId);
    if (!useful)
      warnings.push({ code: "COMPARISON_LEADS_NOWHERE", ...at, message: `the Lab comparison of ${where} gives ${clueName(c.clueId)}, which reveals nothing and is not critical in the solution` });
  }
  for (const c of g.clues.filter((x) => x.container)) {
    const hasFiles = g.items.some((i) => i.containerClueId === c.id);
    const onScene = g.regions.some((r) => r.clueId === c.id && r.on.kind === "scene");
    if (!onScene && !hasFiles) warnings.push({ code: "CONTAINER_WITHOUT_REGION", kind: "clue", id: c.id, item_code: c.code, message: `container ${c.code} has no region on a crime scene` });
    if (c.container === "device" && c.password && now.opened.has(c.id)) {
      const pw = c.password.toLowerCase();
      const readable = [
        ...g.items.filter((i) => reached(now, i) && i.text).map((i) => i.text!),
        ...g.regions.filter((r) => r.revealedText && usable(now, r) && !(r.clueId === c.id && r.on.kind === "scene")).map((r) => r.revealedText!),
      ];
      if (!readable.some((t) => t.toLowerCase().includes(pw)))
        warnings.push({ code: "LOCKED_PASSWORD_NOT_FOUND", kind: "clue", id: c.id, item_code: c.code,
          message: `the password of ${c.code} is not written in any text the player can read (fine if it is in an image)` });
    }
  }

  // ---- 5. interviews (temporary, until Mayar's Character Knowledge check): read-only, from the schema only
  for (const p of g.persons) {
    const pi = items.get(key("person", p.id));
    if (!pi || !p.interrogable || !now.visible.has(key("person", p.id))) continue;
    if (!p.hasPersonality && !g.knowledge.some((k) => k.personId === p.id))
      warnings.push({ code: "INTERVIEW_NOT_READY", kind: "person", id: p.id, item_code: pi.code, message: `${pi.label} can be interviewed but has no personality and no knowledge yet` });
  }
  for (const k of g.knowledge) {
    if (k.disclosure !== "on_confront" || !k.revealClueId || now.findable.has(k.revealClueId)) continue;
    const pi = items.get(key("person", k.personId));
    warnings.push({ code: "KNOWLEDGE_CLUE_UNREACHABLE", kind: "person", id: k.personId, item_code: pi?.code ?? null,
      message: `${pi?.label ?? "a person"} reveals a fact when confronted with ${clueName(k.revealClueId)}, but no finding can be made with that clue` });
  }

  return { problems, warnings, findableNow: [...now.findable], reachable: { now: [...now.visible, ...[...now.files].map((f) => key("evidence", f))]} };

}

/** Tarjan: the strongly connected parts of a small graph */
function stronglyConnected(graph: Map<Key, Set<Key>>): Key[][] {
  let index = 0;
  const idx = new Map<Key, number>(), low = new Map<Key, number>(), stack: Key[] = [], on = new Set<Key>(), out: Key[][] = [];
  const visit = (v: Key) => {
    idx.set(v, index); low.set(v, index); index++; stack.push(v); on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const c: Key[] = [];
      for (let w: Key; (w = stack.pop()!) !== v;) { on.delete(w); c.push(w); }
      on.delete(v); c.push(v);
      out.push(c.reverse());
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return out;
}

/* ------------------------------------------------------------ from the database */
const CONTAINER: Record<string, GClue["container"]> = { "DEV-": "device", "DOC-": "document", "BOOK-": "book", "CCTV-": "cctv" };
const containerOf = (code: string): GClue["container"] => Object.entries(CONTAINER).find(([p]) => code.startsWith(p))?.[1] ?? null;   // same rule as scene.service containerKind

/** what lab.service puts on its table: a video (one frame of it) or an image file */
const canCompare = (media: string | null, file: string | null) => !!file && (media === "video" || /\.(png|jpe?g|webp)(\?.*)?$/i.test(file));

/** Everything the analysis needs, read with the publish transaction (the case row is locked by it). */
export async function loadCaseGraph(db: Tx | typeof prisma, caseId: bigint): Promise<CaseGraph> {
  const s = (v: bigint | null) => (v === null ? null : String(v));
  const [persons, evidence, statements, reports, observations, posts, scenes, connections, clues, regions, rules, comparisons, critical, knowledge] = await Promise.all([
    db.persons.findMany({ where: { case_id: caseId }, select: { person_id: true, code: true, full_name: true, is_hidden_initially: true, is_interrogable: true, personality_prompt: true, bio: true, stated_alibi: true } }),
    db.evidence_items.findMany({ where: { case_id: caseId, origin_type: "police" }, select: { evidence_id: true, media_type: true, file_url: true, code: true, title: true, description: true, is_hidden_initially: true, container_clue_id: true } }),
    db.statements.findMany({ where: { case_id: caseId }, select: { statement_id: true, title: true, statement_text: true, is_hidden_initially: true, person_id: true } }),
    db.police_reports.findMany({ where: { case_id: caseId }, select: { report_id: true, title: true, content: true, is_hidden_initially: true } }),
    db.police_observations.findMany({ where: { case_id: caseId }, select: { observation_id: true, description: true, is_hidden_initially: true } }),
    db.social_posts.findMany({ where: { case_id: caseId }, select: { post_id: true, code: true, caption: true, image_url: true, is_hidden_initially: true, person_id: true } }),
    db.crime_scenes.findMany({ where: { case_id: caseId }, select: { scene_id: true, code: true, title: true, is_hidden_initially: true } }),
    db.person_connections.findMany({ where: { case_id: caseId }, select: { connection_id: true, relation_label: true, is_hidden_initially: true, person_a_id: true, person_b_id: true } }),
    db.clues.findMany({ where: { case_id: caseId }, select: { clue_id: true, code: true } }),
    db.image_regions.findMany({ where: { case_id: caseId }, select: { region_id: true, clue_id: true, scene_id: true, evidence_id: true, post_id: true, revealed_text: true } }),
    db.unlock_rules.findMany({ where: { case_id: caseId }, select: {
      rule_id: true, trigger_type: true, trigger_clue_id: true, trigger_person_id: true, unlock_person_id: true, unlock_evidence_id: true,
      unlock_statement_id: true, unlock_report_id: true, unlock_observation_id: true, unlock_post_id: true, unlock_scene_id: true, unlock_connection_id: true } }),
    db.comparison_rules.findMany({ where: { case_id: caseId }, select: { rule_id: true, region_a_id: true, region_b_id: true, result_clue_id: true } }),
    db.solution_clues.findMany({ where: { case_id: caseId, importance: "critical" }, select: { clue_id: true } }),
    db.character_knowledge.findMany({ where: { persons: { case_id: caseId } }, select: { knowledge_id: true, person_id: true, disclosure: true, reveal_clue_id: true } }),
  ]);

  // a locked device: a region of its clue on a scene with a revealed_text (lock.service getLockPassword)
  const password = new Map<string, string>();
  for (const r of regions) if (r.clue_id !== null && r.scene_id !== null && r.revealed_text?.trim() && !password.has(String(r.clue_id))) password.set(String(r.clue_id), r.revealed_text.trim());

  const target = (r: (typeof rules)[number]): GRule["target"] => {
    const pairs: [ItemKind, bigint | null][] = [["person", r.unlock_person_id], ["evidence", r.unlock_evidence_id], ["statement", r.unlock_statement_id],
      ["report", r.unlock_report_id], ["observation", r.unlock_observation_id], ["post", r.unlock_post_id], ["scene", r.unlock_scene_id], ["connection", r.unlock_connection_id]];
    const [kind, id] = pairs.find(([, v]) => v !== null)!;
    return { kind, id: String(id) };
  };
  const join = (...t: (string | null | undefined)[]) => t.filter(Boolean).join("\n");

  return {
    items: [
      ...persons.map((p) => ({ kind: "person" as const, id: String(p.person_id), code: p.code, label: p.full_name, hidden: p.is_hidden_initially, text: join(p.bio, p.stated_alibi) })),
      ...evidence.map((e) => ({ kind: "evidence" as const, id: String(e.evidence_id), code: e.code, label: e.title, hidden: e.is_hidden_initially, containerClueId: s(e.container_clue_id), text: join(e.title, e.description), comparable: canCompare(e.media_type, e.file_url) })),
      ...statements.map((x) => ({ kind: "statement" as const, id: String(x.statement_id), code: null, label: x.title ?? "statement", hidden: x.is_hidden_initially, personIds: [String(x.person_id)], text: x.statement_text })),
      ...reports.map((x) => ({ kind: "report" as const, id: String(x.report_id), code: null, label: x.title, hidden: x.is_hidden_initially, text: x.content })),
      ...observations.map((x) => ({ kind: "observation" as const, id: String(x.observation_id), code: null, label: x.description.slice(0, 60), hidden: x.is_hidden_initially, text: x.description })),
      ...posts.map((x) => ({ kind: "post" as const, id: String(x.post_id), code: x.code, label: "post", hidden: x.is_hidden_initially, personIds: [String(x.person_id)], text: x.caption ?? "", comparable: !!x.image_url })),
      ...scenes.map((x) => ({ kind: "scene" as const, id: String(x.scene_id), code: x.code, label: x.title, hidden: x.is_hidden_initially })),
      ...connections.map((x) => ({ kind: "connection" as const, id: String(x.connection_id), code: null, label: x.relation_label, hidden: x.is_hidden_initially, personIds: [String(x.person_a_id), String(x.person_b_id)] })),
    ],
    persons: persons.map((p) => ({ id: String(p.person_id), interrogable: p.is_interrogable, hasPersonality: !!p.personality_prompt?.trim() })),
    clues: clues.map((c) => ({ id: String(c.clue_id), code: c.code, container: containerOf(c.code), password: password.get(String(c.clue_id)) ?? null })),
    regions: regions.map((r) => ({
      id: String(r.region_id), clueId: s(r.clue_id), revealedText: r.revealed_text,
      on: r.scene_id !== null ? { kind: "scene" as const, id: String(r.scene_id) } : r.evidence_id !== null ? { kind: "evidence" as const, id: String(r.evidence_id) } : { kind: "post" as const, id: String(r.post_id) },
    })),
    rules: rules.map((r) => ({ id: String(r.rule_id), type: r.trigger_type as GRule["type"], clueId: String(r.trigger_clue_id), personId: s(r.trigger_person_id), target: target(r) })),
    comparisons: comparisons.map((c) => ({ id: String(c.rule_id), regionA: String(c.region_a_id), regionB: String(c.region_b_id), clueId: String(c.result_clue_id) })),
    criticalClueIds: critical.map((c) => String(c.clue_id)),
    knowledge: knowledge.map((k) => ({ id: String(k.knowledge_id), personId: String(k.person_id), disclosure: k.disclosure, revealClueId: s(k.reveal_clue_id) })),
  };
}

/** The publish check of one case (read only). Use the publish transaction's tx to see the locked case. */
export async function checkReachability(db: Tx | typeof prisma, caseId: bigint): Promise<ReachabilityResult> {
  return solveReachability(await loadCaseGraph(db, caseId));
}
