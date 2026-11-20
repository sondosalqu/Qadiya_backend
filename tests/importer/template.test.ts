import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema } from "../../src/importer/schema.js";

// the official template must stay compatible with the algorithm
describe("the QADIYA case template", () => {
  it("a case written from the template is accepted with no issue", async () => {
    const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
    expect(x.issues).toEqual([]);
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(true);
    expect(x.ground_truth!.culprits.map((c) => x.persons.find((p) => p.key === c.person)!.name)).toEqual(["Rami Qadri"]);
  });
  it("the empty template is refused, and the admin is told to fill it in", async () => {
    const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Template.docx"));
    expect(x.issues[0]).toMatchObject({ level: "error", code: "PLACEHOLDER_LEFT" });
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(false);
  });
});
