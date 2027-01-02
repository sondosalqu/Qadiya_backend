import { splitSentences } from "./util/summarize.js";
import type { StatementOut } from "./parse/documents.js";
import type { GroundTruthOut, ClueCandidateOut, ItemRef } from "./parse/ground-truth.js";
import type { NameResolver } from "./util/names.js";

/* =====================================================================
   SUGGESTIONS — proposals only. The importer never reads them; the admin
   turns the good ones into design data in the wizard.

   lies:      a sentence of a statement that claims an alibi ("I did not go
              out", "I never left my post") by a person who, according to the
              Final Investigation Report, physically MOVED during the crime
              (the event starts with the person and says enters / leaves /
              parks / opens ...) or was found to have lied. A phone call made
              from home does not contradict "I was at home".
   lab_pairs: two exhibits that the report says "correspond" / "match"
              → a visual comparison the admin can configure in the lab.
   reveals:   left empty on purpose. What unlocks what is a game-design
              choice; guessing it from text would be unreliable.
   ===================================================================== */

export interface Suggestions {
  lies: { person: string; statement: string; claim: string; contradicted_by: ItemRef[]; confidence: number }[];
  reveals: { target: ItemRef; because_of: ItemRef; confidence: number }[];
  lab_pairs: { a: ItemRef; b: ItemRef; clue: string | null; confidence: number }[];
}

// alibi-like claims: being somewhere else, or never moving
//   "I did not go out", "I never came back", "... and did not return", "I left at 20:00", "I was at home"
const ALIBI = /\b(i (?:did not|didn't|never) (?:go|went|leave|left|come|came|return|returned)\b|(?:did not|didn't|never) (?:return|returned|come back|came back|go back|went back)\b|i left (?:at|around|about) (?:\d|ten|nine|eight|seven|six|five|eleven|twelve|midnight|noon)|never left|was at home|stayed at (?:home|the)|all (?:night|evening)|whole (?:night|evening)|the whole time|did not go out|didn't go out)/i;
const MOVE = /\b(enter|enters|entered|open|opens|opened|leave|leaves|left|park|parks|parked|arrive|arrives|arrived|walk|walks|walked|strike|strikes|struck|lock|locks|locked|drive|drives|drove|go|goes|went|run|runs|ran|return|returns|returned|come|comes|came|climb|climbs|climbed)\b/i;
export const MATCH = /\b(correspond|corresponds|match|matches|matching|same|identical|similar)\b/i;

// one sentence per claim; in Q/A only the answers count
function claims(s: StatementOut): string[] {
  const lines = s.format === "qa"
    ? s.text.split("\n").filter((l) => /^A\s*[:.]/.test(l)).map((l) => l.replace(/^A\s*[:.]\s*/, ""))
    : [s.text];
  return lines.flatMap(splitSentences).filter((x) => ALIBI.test(x));
}

export function suggest(statements: StatementOut[], gt: GroundTruthOut | null, clues: ClueCandidateOut[], resolver: NameResolver): Suggestions {
  const lies: Suggestions["lies"] = [];
  const lab_pairs: Suggestions["lab_pairs"] = [];
  if (!gt) return { lies, reveals: [], lab_pairs };

  // proofs that show where each person really was
  const proofsFor = new Map<string, ItemRef[]>();
  const addProofs = (person: string, refs: ItemRef[]) =>
    proofsFor.set(person, [...(proofsFor.get(person) ?? []), ...refs.filter((r) => !(proofsFor.get(person) ?? []).some((x) => x.key === r.key))]);

  for (const ev of gt.timeline) {                                 // the person is the subject AND moves
    if (!MOVE.test(ev.event)) continue;
    for (const p of resolver.list()) {
      const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const first = p.name.split(/\s+/)[0];
      if (new RegExp(`^(${esc(p.name)}|${esc(first)})('s)?\\b`, "i").test(ev.event.trim())) addProofs(p.key, [ev.established_by]);
    }
  }
  for (const e of gt.eliminated)                                   // "... and lied about it"
    if (/\b(lied|lie|false|untrue|left his post|left her post|was not where)\b/i.test(e.reason)) addProofs(e.person, e.established_by);

  for (const s of statements) {
    const proofs = proofsFor.get(s.person);
    if (!proofs?.length) continue;
    for (const claim of claims(s)) {
      lies.push({ person: s.person, statement: s.key, claim, contradicted_by: proofs.slice(0, 5), confidence: 0.6 });
    }
  }

  for (const p of [...gt.principal_evidence, ...gt.corroborating_evidence]) {
    if (p.refs.length < 2 || !MATCH.test(p.explanation)) continue;
    const clue = clues.find((c) => c.refs.length === p.refs.length && c.refs.every((r, k) => r.key === p.refs[k].key));
    lab_pairs.push({ a: p.refs[0], b: p.refs[1], clue: clue?.key ?? null, confidence: 0.8 });
  }

  return { lies, reveals: [], lab_pairs };
}
