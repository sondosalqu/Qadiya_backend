import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema } from "../../src/importer/schema.js";
import { codesIn, normCode, normPersonRef } from "../../src/importer/util/codes.js";
import { parseTime } from "../../src/importer/util/dates.js";

/* Regression tests for the 7 evaluation cases (tests/importer/cases/*.docx).
   The full report with precision / recall is:  npx tsx scripts/evaluate.ts  */

const DIR = "tests/importer/cases";
const golden: Record<string, any> = JSON.parse(readFileSync(`${DIR}/golden.json`, "utf8"));

describe("codes written in many ways", () => {
  it.each([["E-13", ["E-13"]], ["Exhibit 3 and Exhibit 4", ["E-03", "E-04"]], ["Exhibits 4 and 5", ["E-04", "E-05"]],
           ["Exhibit No. 7", ["E-07"]], ["Exh. 2", ["E-02"]], ["the 3 men", []], ["see 12 pages", []]])("%s", (text, codes) => {
    expect(codesIn(text)).toEqual(codes);
  });
  it("a bare number is a code only inside an exhibit column", () => {
    expect(normCode("3", true)).toBe("E-03");
    expect(normCode("3")).toBe(null);
  });
  it("P1 is P-01", () => {
    expect([normPersonRef("P1"), normPersonRef("p 12"), normPersonRef("Person 1")]).toEqual(["P-01", "P-12", null]);
  });
  it("police times with hrs, but never a year or an amount", () => {
    expect(parseTime("28th October 2026, 2155 hrs")).toEqual({ h: 21, mi: 55 });
    expect(parseTime("paid 2026 JOD")).toBe(null);
  });
});

describe("the 7 evaluation cases", () => {
  for (const [file, g] of Object.entries(golden)) {
    if (file.startsWith("_")) continue;
    it(`${file}: ${g.accept ? "accepted, with the right solution" : "rejected"}`, async () => {
      const x = await extractCase(readFileSync(`${DIR}/${file}.docx`));
      const ok = importReadyExtractionSchema.safeParse(x).success && !x.issues.some((i) => i.level === "error");
      expect(ok).toBe(g.accept);
      if (!g.accept) return;
      const name = (k: string) => x.persons.find((p) => p.key === k)?.name;
      expect(x.persons.map((p) => p.name).sort()).toEqual(g.persons.map((p: string[]) => p[0]).sort());
      expect(x.evidence.map((e) => `${e.key}${e.hidden ? "*" : ""}`).sort()).toEqual(g.evidence.map((e: any[]) => `${e[0]}${e[2] ? "*" : ""}`).sort());
      expect(x.ground_truth!.culprits.map((c) => name(c.person))).toEqual(g.culprits);
      expect(x.ground_truth!.timeline.map((t) => [t.time, t.established_by.key])).toEqual(g.timeline);
    });
  }
});
