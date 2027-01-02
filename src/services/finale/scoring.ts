import { describesAnotherAct } from "./acts.js";
import { kindOfVerb, meaningOf } from "./relations.js";

/* =====================================================================
   The score of a submitted conclusion. Pure: no database, no clock, no AI, so the same submission of the
   same case always gives the same result. Everything is compared by ids, never by the player's free text.

   A "ref" names one record: "person:4", "evidence:12", "clue:7", "statement:3".

   People (P)         T accused culprits, F accused innocents, M missed culprits:  P = T / (T + F + M)
   Evidence (E)       only clues the player could collect. Up to 5 findings, so C = min(critical, 5) and
                      S = min(supporting, 2, 5 - C):  E = 80% critical found / C + 20% supporting found / S
                      (all on the one that exists), minus 20% for each red herring. A clue counts once.
   Timeline (T)       one event of the player for one true event, once. It must rest on the same record, within
                      30 minutes, not name somebody else, and not describe another act (acts.ts). Then:
                      evidence 40% + time 30% (within 10 min full, within 30 half) + person 30% (0 if left empty)
                      events = sum / max(N, chosen - 2);  order = right pairs / all pairs × matched / N
                      T = 75% events + 25% order  (one true event: events only)
   Relationships (R)  per pair of ends: the link 50%, its kind in the right direction 50%;  R = sum / max(N, chosen)
   Efficiency (F)     points left / starting points × P  (points saved on a wrong accusation are worth nothing)

   Overall = Σ weight × score / Σ weight over the parts that can be graded, with the weights of THIS case.
   A part with nothing to grade is null and its weight goes to the others.
   Then a ceiling by outcome: wrong accusation 40, an incomplete or mixed accusation 75.
   Success = exactly the culprits, evidence ≥ 60, and timeline ≥ 50 when the case has one that can be graded.
   ===================================================================== */

export const MAX_FINDINGS = 5;
export const MIN_FINDINGS = 2;
export const MAX_CONNECTIONS = 6;
export const STRONG_EVIDENCE = 60;
export const STRONG_TIMELINE = 50;
export const CEILING = { wrong: 40, partial: 75 } as const;

export type Importance = "critical" | "supporting" | "red_herring";
export type Outcome = "success" | "partial" | "wrong";
export type PartialReason = "missing_culprit" | "innocent_accused" | "weak_evidence" | "weak_timeline";
export type Part = "people" | "evidence" | "timeline" | "relationships" | "efficiency";

export interface SolutionEvent { id: string; title: string; seq: number; at: number | null; ref: string; personIds: string[]; available: boolean }
export interface SolutionRelation { id: string; from: string; to: string; verb: string; available: boolean }
export interface Solution {
  weights: Record<Part, number>;
  culprits: string[];
  clues: { id: string; importance: Importance; available: boolean }[];
  timeline: SolutionEvent[];
  relationships: SolutionRelation[];
  initialPoints: number;
}

export interface PlayerEvent { id: string; title: string; at: number; end: number | null; personId: string | null; refs: string[] }
export interface PlayerConnection { id: string; from: string[]; to: string[]; type: string; label: string | null }
export interface Submission {
  accused: string[];
  findings: { id: string; clueIds: string[] }[];
  events: PlayerEvent[];                       // in the order the player gave them
  connections: PlayerConnection[];
  pointsRemaining: number;
}

export type FindingVerdict = "critical" | "supporting" | "red_herring" | "duplicate" | "not_relevant";
export interface EventMatch { solutionId: string; eventId: string; time: "exact" | "close" | null; person: boolean | null; credit: number }
export interface RelationMatch { solutionId: string; connectionId: string; type: boolean; credit: number }
export interface Score {
  outcome: Outcome;
  reasons: PartialReason[];
  overall: number;
  weighted: number;                            // before the ceiling
  ceiling: number | null;                      // set only when it lowered the score
  parts: Record<Part, { score: number | null; weight: number }>;
  people: { correct: string[]; innocent: string[]; missed: string[] };
  evidence: { verdicts: { id: string; verdict: FindingVerdict; clueId: string | null }[]; missed: string[]; notCollectable: string[] };
  timeline: { matches: EventMatch[]; missed: string[]; notCollectable: string[]; extra: string[]; order: number | null };
  relationships: { matches: RelationMatch[]; missed: string[]; notGraded: string[]; extra: string[] };
}

const pct = (fraction: number) => Math.round(Math.min(1, Math.max(0, fraction)) * 10_000) / 100;
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

/* ---------------------------------------------------------------- people */
function people(sol: Solution, accused: string[]) {
  const culprits = new Set(sol.culprits), chosen = new Set(accused);
  const correct = [...chosen].filter((p) => culprits.has(p));
  const innocent = [...chosen].filter((p) => !culprits.has(p));
  const missed = [...culprits].filter((p) => !chosen.has(p));
  return { correct, innocent, missed, fraction: correct.length / Math.max(1, correct.length + innocent.length + missed.length) };
}

/* -------------------------------------------------------------- evidence */
const RANK: Importance[] = ["critical", "supporting", "red_herring"];

function evidence(sol: Solution, findings: Submission["findings"]) {
  const clues = new Map(sol.clues.map((c) => [c.id, c]));
  const used = new Set<string>();
  const verdicts = findings.map((f): Score["evidence"]["verdicts"][number] => {
    const known = uniq(f.clueIds).map((id) => clues.get(id)).filter((c) => c !== undefined)
      .sort((a, b) => RANK.indexOf(a.importance) - RANK.indexOf(b.importance));
    if (!known.length) return { id: f.id, verdict: "not_relevant", clueId: null };
    const fresh = known.find((c) => !used.has(c.id));
    if (!fresh) return { id: f.id, verdict: "duplicate", clueId: known[0].id };
    // one that repeats a useful clue is a repeat, even if the same exhibit is also part of a red herring
    if (fresh.importance === "red_herring" && known[0].importance !== "red_herring") return { id: f.id, verdict: "duplicate", clueId: known[0].id };
    used.add(fresh.id);
    return { id: f.id, verdict: fresh.importance, clueId: fresh.id };
  });
  // a clue the player did use was collectable, whatever the map of the case says
  const usable = (c: Solution["clues"][number]) => c.available || used.has(c.id);
  const target = (i: Importance) => sol.clues.filter((c) => c.importance === i && usable(c)).length;
  const got = (v: FindingVerdict) => verdicts.filter((x) => x.verdict === v).length;
  const C = Math.min(target("critical"), MAX_FINDINGS);
  const S = Math.min(target("supporting"), 2, MAX_FINDINGS - C);
  const crit = C ? Math.min(1, got("critical") / C) : 0;
  const supp = S ? Math.min(1, got("supporting") / S) : 0;
  const base = C && S ? 0.8 * crit + 0.2 * supp : C ? crit : supp;
  const wanted = sol.clues.filter((c) => c.importance !== "red_herring" && !used.has(c.id));
  return {
    verdicts,
    missed: wanted.filter((c) => c.available).map((c) => c.id),
    notCollectable: wanted.filter((c) => !c.available).map((c) => c.id),
    fraction: C || S ? base - 0.2 * got("red_herring") : null,
  };
}

/* -------------------------------------------------------------- timeline */
const MIN = 60_000;
const FREE_EXTRA_EVENTS = 2;

/** minutes between the true time and the player's; a range longer than an hour is judged by its middle */
function minutesOff(e: PlayerEvent, at: number): number {
  if (e.end === null || e.end <= e.at) return Math.abs(e.at - at) / MIN;
  if (e.end - e.at > 60 * MIN) return Math.abs((e.at + e.end) / 2 - at) / MIN;
  return at < e.at ? (e.at - at) / MIN : at > e.end ? (at - e.end) / MIN : 0;
}

function compareEvent(t: SolutionEvent, e: PlayerEvent): (EventMatch & { off: number }) | null {
  if (!e.refs.includes(t.ref)) return null;                          // the right hour and person alone prove nothing
  const off = t.at === null ? 0 : minutesOff(e, t.at);
  if (off > 30) return null;                                         // one exhibit can prove several events of a night
  const known = t.personIds.length > 0;
  if (known && e.personId !== null && !t.personIds.includes(e.personId)) return null;
  if (describesAnotherAct(t.title, e.title)) return null;
  const time = t.at === null ? null : off <= 10 ? "exact" : "close";
  const person = known ? e.personId !== null : null;
  const parts: [number, number][] = [[0.4, 1]];
  if (time !== null) parts.push([0.3, time === "exact" ? 1 : 0.5]);
  if (person !== null) parts.push([0.3, person ? 1 : 0]);
  const credit = parts.reduce((s, [w, v]) => s + w * v, 0) / parts.reduce((s, [w]) => s + w, 0);
  return { solutionId: t.id, eventId: e.id, time, person, credit, off };
}

function timeline(sol: Solution, chosen: PlayerEvent[]) {
  const events = chosen.filter((e, i) => chosen.findIndex((x) => x.id === e.id) === i);
  const pairs = sol.timeline.flatMap((t) => events.flatMap((e) => compareEvent(t, e) ?? []))
    .sort((a, b) => b.credit - a.credit || a.off - b.off);
  const matches: EventMatch[] = [];
  for (const { off: _off, ...p } of pairs)
    if (!matches.some((m) => m.solutionId === p.solutionId || m.eventId === p.eventId)) matches.push(p);

  const seq = new Map(sol.timeline.map((t) => [t.id, t.seq]));
  const place = new Map(events.map((e, i) => [e.id, i]));
  matches.sort((a, b) => seq.get(a.solutionId)! - seq.get(b.solutionId)!);
  const matched = new Set(matches.map((m) => m.solutionId));
  const N = sol.timeline.filter((t) => t.available || matched.has(t.id)).length;

  let right = 0, all = 0;
  for (let i = 0; i < matches.length; i++)
    for (let j = i + 1; j < matches.length; j++) { all++; if (place.get(matches[i].eventId)! < place.get(matches[j].eventId)!) right++; }
  const order = N < 2 ? null : all ? (right / all) * (matches.length / N) : 0;
  const sum = matches.reduce((s, m) => s + m.credit, 0) / Math.max(N, events.length - FREE_EXTRA_EVENTS, 1);
  const missed = sol.timeline.filter((t) => !matched.has(t.id));
  return {
    matches, order: order === null ? null : pct(order),
    missed: missed.filter((t) => t.available).map((t) => t.id),
    notCollectable: missed.filter((t) => !t.available).map((t) => t.id),
    extra: events.filter((e) => !matches.some((m) => m.eventId === e.id)).map((e) => e.id),
    fraction: N ? (order === null ? sum : 0.75 * sum + 0.25 * order) : null,
  };
}

/* --------------------------------------------------------- relationships */
function relationships(sol: Solution, chosen: PlayerConnection[]) {
  const conns = chosen.filter((c, i) => chosen.findIndex((x) => x.id === c.id) === i);
  // the board keeps one connection per pair, so the true relationships are graded per pair too
  const pairKey = (r: SolutionRelation) => [r.from, r.to].sort().join("|");
  const pairs = new Map<string, SolutionRelation[]>();
  for (const r of sol.relationships) pairs.set(pairKey(r), [...(pairs.get(pairKey(r)) ?? []), r]);

  const compare = (r: SolutionRelation, c: PlayerConnection): RelationMatch | null => {
    const straight = c.from.includes(r.from) && c.to.includes(r.to);
    const back = c.from.includes(r.to) && c.to.includes(r.from);
    if (!straight && !back) return null;
    const kind = kindOfVerb(r.verb);
    const m = meaningOf(c.type, c.label);
    const type = kind !== null && m.kinds.includes(kind) && (m.reversed ? back : straight);
    return { solutionId: r.id, connectionId: c.id, type, credit: type ? 1 : 0.5 };
  };

  const matches: RelationMatch[] = [], missed: string[] = [], notGraded: string[] = [];
  const spent = new Set<string>(), ignored = new Set<string>();
  let N = 0;
  for (const rs of pairs.values()) {
    const gradable = rs.filter((r) => r.available && kindOfVerb(r.verb) !== null);
    const found = (list: SolutionRelation[]) => list.flatMap((r) => conns.filter((c) => !spent.has(c.id)).flatMap((c) => compare(r, c) ?? []));
    notGraded.push(...rs.filter((r) => !gradable.includes(r)).map((r) => r.id));
    if (!gradable.length) { for (const m of found(rs)) ignored.add(m.connectionId); continue; }
    N++;
    const best = found(gradable).sort((a, b) => b.credit - a.credit)[0];
    if (best) { matches.push(best); spent.add(best.connectionId); } else missed.push(gradable[0].id);
  }
  const extra = conns.filter((c) => !spent.has(c.id) && !ignored.has(c.id)).map((c) => c.id);
  const target = Math.min(N, MAX_CONNECTIONS);
  const sum = matches.reduce((s, m) => s + m.credit, 0);
  return { matches, missed, notGraded, extra, fraction: N ? sum / Math.max(target, matches.length + extra.length) : null };
}

/* ---------------------------------------------------------------- result */
export function scoreConclusion(sol: Solution, sub: Submission): Score {
  if (!sol.culprits.length) throw new Error("finale: the solution has no culprit");
  const p = people(sol, sub.accused);
  const { fraction: ef, ...ev } = evidence(sol, sub.findings);
  const { fraction: tf, ...tl } = timeline(sol, sub.events);
  const { fraction: rf, ...rel } = relationships(sol, sub.connections);
  const saved = Math.min(1, Math.max(0, sub.pointsRemaining / Math.max(1, sol.initialPoints)));

  const score: Record<Part, number | null> = {
    people: pct(p.fraction),
    evidence: ef === null ? null : pct(ef),
    timeline: tf === null ? null : pct(tf),
    relationships: rf === null ? null : pct(rf),
    efficiency: pct(saved * p.fraction),
  };
  const names = Object.keys(score) as Part[];
  const graded = names.filter((n) => score[n] !== null);
  const total = graded.reduce((s, n) => s + sol.weights[n], 0);
  const weighted = total > 0 ? Math.round((graded.reduce((s, n) => s + sol.weights[n] * score[n]!, 0) / total) * 100) / 100 : 0;

  const reasons: PartialReason[] = [];
  if (p.missed.length) reasons.push("missing_culprit");
  if (p.innocent.length) reasons.push("innocent_accused");
  if (score.evidence !== null && score.evidence < STRONG_EVIDENCE) reasons.push("weak_evidence");
  if (score.timeline !== null && score.timeline < STRONG_TIMELINE) reasons.push("weak_timeline");
  const wrong = p.correct.length === 0 || p.innocent.length > p.correct.length;
  const outcome: Outcome = wrong ? "wrong" : reasons.length ? "partial" : "success";
  const limit = wrong ? CEILING.wrong : p.missed.length || p.innocent.length ? CEILING.partial : 100;

  return {
    outcome, reasons, weighted,
    overall: Math.min(weighted, limit),
    ceiling: weighted > limit ? limit : null,
    parts: Object.fromEntries(names.map((n) => [n, { score: score[n], weight: sol.weights[n] }])) as Score["parts"],
    people: { correct: p.correct, innocent: p.innocent, missed: p.missed },
    evidence: ev, timeline: tl, relationships: rel,
  };
}
