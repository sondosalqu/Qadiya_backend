import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema, type Extraction } from "../../src/importer/schema.js";
import { MUTATIONS, randomCombination, unpack, repack, type Mutation } from "./mutate.js";

/* =====================================================================
   ROBUSTNESS (mutation / metamorphic testing)
   The same case written in other ways must give the SAME extraction.
   ===================================================================== */

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";
const COMBINATIONS = 30;          // random mixes of 3 mutations each

// what must not change (the meaning of the case), ignoring wording of warnings
export function meaning(x: Extraction) {
  const g = x.ground_truth;
  return {
    case: [x.case.case_number, x.case.title, x.case.priority, x.case.incident_at, x.case.victim],
    persons: x.persons.map((p) => [p.key, p.name, p.role, p.age, p.hidden]),
    connections: x.connections.map((c) => [c.person_a, c.person_b]),
    evidence: x.evidence.map((e) => [e.key, e.media_type, e.hidden, e.collected_at]),
    scenes: x.scenes.map((s) => [s.key, s.hidden]),
    statements: x.statements.map((s) => [s.key, s.person, s.format, s.hidden, s.recorded_at]),
    reports: x.reports.map((r) => [r.key, r.report_type, r.hidden]).sort(),
    observations: x.observations.map((o) => [o.logged_at, o.related_evidence]),
    posts: x.posts.map((p) => [p.key, p.author, p.tagged, p.posted_at, p.hidden]),
    culprits: g?.culprits.map((c) => [c.person, c.role]),
    timeline: g?.timeline.map((t) => [t.seq, t.time, t.established_by.key]),
    relationships: g?.relationships.map((r) => [r.from, r.verb, r.to]),
    clues: x.clue_candidates.map((c) => [c.key, c.importance]),
  };
}

// the expected meaning after the mutations: the golden one, minus what they delete on purpose
function expected(golden: ReturnType<typeof meaning>, mutations: Mutation[]) {
  const removed = new Set(mutations.flatMap((m) => m.removes ?? []));
  return { ...golden, reports: golden.reports.filter((r) => !removed.has(r[0] as string)) };
}

async function run(original: Buffer, mutations: Mutation[]) {
  let parts = await unpack(original);
  for (const m of mutations) parts = m.apply(parts);
  return extractCase(await repack(original, parts));
}

describe("robustness — the same case written in other ways", () => {
  let original: Buffer;
  let golden: ReturnType<typeof meaning>;
  beforeAll(async () => {
    original = readFileSync(FIXTURE);
    golden = meaning(await extractCase(original));
  }, 20_000);

  for (const m of MUTATIONS) {
    it(m.name, async () => {
      const x = await run(original, [m]);
      expect(importReadyExtractionSchema.safeParse(x).success).toBe(true);
      expect(meaning(x)).toEqual(expected(golden, [m]));
    }, 20_000);
  }

  it(`${COMBINATIONS} random mixes of 3 mutations`, async () => {
    const failed: string[] = [];
    for (let seed = 1; seed <= COMBINATIONS; seed++) {
      const mix = randomCombination(seed, 3);
      const x = await run(original, mix);
      const ok = importReadyExtractionSchema.safeParse(x).success && JSON.stringify(meaning(x)) === JSON.stringify(expected(golden, mix));
      if (!ok) failed.push(`seed ${seed}: ${mix.map((m) => m.name).join(" + ")}`);
    }
    console.log(`robustness: ${COMBINATIONS - failed.length}/${COMBINATIONS} mixes give the same case`);
    expect(failed).toEqual([]);
  }, 120_000);
});
