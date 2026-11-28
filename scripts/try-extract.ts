/* Try the algorithm on any Word case file:
     npx tsx scripts/try-extract.ts "C:\path\to\My Case.docx"
   Prints a summary and writes the full result next to the file (My Case.extraction.json). */
import { readFileSync, writeFileSync } from "node:fs";
import { extractCase } from "../src/importer/extract.js";
import { importReadyExtractionSchema } from "../src/importer/schema.js";

const file = process.argv[2];
if (!file) { console.log('Usage: npx tsx scripts/try-extract.ts "path/to/case.docx"'); process.exit(1); }

const x = await extractCase(readFileSync(file));
const out = file.replace(/\.docx$/i, "") + ".extraction.json";
writeFileSync(out, JSON.stringify(x, null, 2));

console.log(`\nCase ${x.case.case_number} — ${x.case.title}`);
console.table({
  persons: x.persons.length, evidence: x.evidence.length, scenes: x.scenes.length, statements: x.statements.length,
  reports: x.reports.length, observations: x.observations.length, posts: x.posts.length,
  culprits: x.ground_truth?.culprits.length ?? 0, timeline: x.ground_truth?.timeline.length ?? 0, clues: x.clue_candidates.length,
});
for (const i of x.issues) console.log(`${i.level === "error" ? "❌" : "⚠️ "} ${i.code}: ${i.message}${i.location ? "  [" + i.location + "]" : ""}`);
for (const u of x.unclassified) console.log(`❓ not understood: ${u.heading} [${u.location}]`);
const gate = importReadyExtractionSchema.safeParse(x);
console.log(gate.success ? "\n✅ Ready to import." : "\n⛔ Not ready to import: " + gate.error.issues.map((e) => e.message).join("; "));
console.log(`Full result: ${out}\n`);
