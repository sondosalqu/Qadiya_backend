/* =====================================================================
   EVALUATION — runs the algorithm on every case file and compares the
   result with the golden answer written by hand (golden.json).

     npx tsx scripts/evaluate.ts            → all files
     npx tsx scripts/evaluate.ts dev        → only the dev set
     npx tsx scripts/evaluate.ts heldout    → only the held-out set

   For every category it counts:
     TP = items found AND correct, FP = items found but wrong/extra, FN = items missed
     precision = TP / (TP + FP)   "of what it found, how much is right"
     recall    = TP / (TP + FN)   "of what exists, how much it found"
   ===================================================================== */
import { readFileSync } from "node:fs";
import { extractCase } from "../src/importer/extract.js";
import { importReadyExtractionSchema, type Extraction } from "../src/importer/schema.js";

const DIR = "tests/importer/cases";
type Golden = Record<string, any>;
const golden: Golden = JSON.parse(readFileSync(`${DIR}/golden.json`, "utf8"));
const only = process.argv[2];                              // "dev" | "heldout" | undefined

interface Count { tp: number; fp: number; fn: number }
const zero = (): Count => ({ tp: 0, fp: 0, fn: 0 });
const add = (a: Count, b: Count) => { a.tp += b.tp; a.fp += b.fp; a.fn += b.fn; };

// compares two lists of items as multisets (the same item may appear twice, e.g. two statements of one person)
function compare(pred: string[], gold: string[]): Count & { missed: string[]; extra: string[] } {
  const left = [...gold];
  const extra: string[] = [];
  for (const p of pred) {
    const i = left.indexOf(p);
    if (i >= 0) left.splice(i, 1); else extra.push(p);
  }
  return { tp: gold.length - left.length, fp: extra.length, fn: left.length, missed: left, extra };
}

const CATS = ["case", "persons", "evidence", "statements", "posts", "culprits", "eliminated", "timeline", "importance"] as const;
type Cat = (typeof CATS)[number];

function score(x: Extraction, g: any) {
  const nameOf = new Map(x.persons.map((p) => [p.key, p.name]));
  const n = (k: string | null | undefined) => (k ? nameOf.get(k) ?? `?${k}` : "null");
  const out: Partial<Record<Cat, ReturnType<typeof compare>>> = {};

  out.case = compare(
    Object.entries(g.case).map(([k, v]) => `${k}=${k === "victim" ? n((x.case as any).victim) : (x.case as any)[k]}`),
    Object.entries(g.case).map(([k, v]) => `${k}=${v}`),
  );
  out.persons = compare(x.persons.map((p) => `${p.name}|${p.role}|${p.hidden}`), g.persons.map((p: any[]) => p.join("|")));
  out.evidence = compare(x.evidence.map((e) => `${e.key}|${e.media_type}|${e.hidden}`), g.evidence.map((e: any[]) => e.join("|")));
  out.statements = compare(x.statements.map((s) => `${n(s.person)}|${s.format}|${s.hidden}`), g.statements.map((s: any[]) => s.join("|")));
  out.posts = compare(x.posts.map((p) => `${n(p.author)}|${p.tagged.map(n).sort().join(",")}`),
                      g.posts.map(([a, t]: [string, string[]]) => `${a}|${[...t].sort().join(",")}`));
  const gt = x.ground_truth;
  out.culprits = compare(gt ? gt.culprits.map((c) => n(c.person)) : [], g.culprits);
  out.eliminated = compare(gt ? gt.eliminated.map((e) => n(e.person)) : [], g.eliminated);
  // the order matters: an event counts only if it is at the same position
  out.timeline = compare(gt ? gt.timeline.map((t, i) => `${i + 1}. ${t.time} ${t.established_by.key}`) : [],
                         g.timeline.map(([t, k]: string[], i: number) => `${i + 1}. ${t} ${k}`));
  // importance of every item named in the solution (if an item is in two clues, the strongest one counts)
  const rank = { critical: 3, supporting: 2, red_herring: 1 } as const;
  const imp = new Map<string, keyof typeof rank>();
  for (const c of x.clue_candidates) for (const r of c.refs) {
    const old = imp.get(r.key);
    if (!old || rank[c.importance] > rank[old]) imp.set(r.key, c.importance);
  }
  out.importance = compare([...imp].map(([k, v]) => `${k}=${v}`), Object.entries(g.importance).map(([k, v]) => `${k}=${v}`));
  return out;
}

const pct = (a: number, b: number) => (b === 0 ? "  —  " : `${((100 * a) / b).toFixed(0).padStart(3)}%`);
const totals: Record<string, Record<Cat, Count>> = {};
const gateTotals: Record<string, { right: number; all: number }> = {};

for (const [file, g] of Object.entries(golden)) {
  if (file.startsWith("_") || (only && g.set !== only)) continue;
  const x = await extractCase(readFileSync(`${DIR}/${file}.docx`));
  const errors = x.issues.filter((i) => i.level === "error");
  const accepted = importReadyExtractionSchema.safeParse(x).success && errors.length === 0;
  const gate = (gateTotals[g.set] ??= { right: 0, all: 0 });
  gate.all++;

  console.log(`\n━━━ ${file}  [${g.set}] ━━━`);
  if (!g.accept) {
    const why = errors.map((e) => e.code);
    const right = !accepted && why.some((c) => g.reject_codes_any.includes(c));
    if (right) gate.right++;
    console.log(`${right ? "✅" : "❌"} expected: REJECT   got: ${accepted ? "ACCEPT" : "REJECT"}   reasons: ${why.join(", ") || "none"}`);
    continue;
  }
  if (accepted) gate.right++;
  console.log(`${accepted ? "✅" : "❌"} expected: ACCEPT   got: ${accepted ? "ACCEPT" : "REJECT"}`);
  for (const i of x.issues) console.log(`   ${i.level === "error" ? "❌" : "⚠️ "} ${i.code}: ${i.message}`);

  const s = score(x, g);
  const t = (totals[g.set] ??= Object.fromEntries(CATS.map((c) => [c, zero()])) as Record<Cat, Count>);
  for (const c of CATS) {
    const r = s[c]!;
    add(t[c], r);
    const ok = r.fp === 0 && r.fn === 0;
    console.log(`   ${ok ? "✓" : "✗"} ${c.padEnd(11)} ${r.tp}/${r.tp + r.fn}` +
      (r.missed.length ? `   missed: ${r.missed.join(" ; ")}` : "") + (r.extra.length ? `   wrong/extra: ${r.extra.join(" ; ")}` : ""));
  }
}

console.log("\n══════════ SUMMARY ══════════");
for (const [set, t] of Object.entries(totals)) {
  console.log(`\n${set.toUpperCase()}   accept/reject decision: ${gateTotals[set].right}/${gateTotals[set].all} correct`);
  console.log("category      precision  recall");
  let all = zero();
  for (const c of CATS) { add(all, t[c]); console.log(`${c.padEnd(13)} ${pct(t[c].tp, t[c].tp + t[c].fp)}      ${pct(t[c].tp, t[c].tp + t[c].fn)}`); }
  console.log(`${"ALL".padEnd(13)} ${pct(all.tp, all.tp + all.fp)}      ${pct(all.tp, all.tp + all.fn)}`);
}
for (const [set, gt] of Object.entries(gateTotals)) if (!totals[set])
  console.log(`\n${set.toUpperCase()}   accept/reject decision: ${gt.right}/${gt.all} correct`);
