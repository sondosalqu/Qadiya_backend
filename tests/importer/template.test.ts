import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema } from "../../src/importer/schema.js";
import { readDocx } from "../../src/importer/read-docx.js";
import { VOICE_NAMES } from "../../src/validators/knowledge.validator.js";

// the official template must stay compatible with the algorithm
describe("the QADIYA case template", () => {
  it("a case written from the template is accepted with no issue", async () => {
    const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
    expect(x.issues).toEqual([]);
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(true);
    expect(x.ground_truth!.culprits.map((c) => x.persons.find((p) => p.key === c.person)!.name)).toEqual(["Rami Qadri"]);
  });
  it("the example shows the character sheets: every disclosure, a lie, a voice and a look", async () => {
    const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
    const name = (key: string) => x.persons.find((p) => p.key === key)!.name;
    expect(x.characters.map((c) => [name(c.person), c.voice_name, c.facts.length])).toEqual([["Rami Qadri", "Charon", 4], ["Hatem Saleh", "Puck", 2]]);
    expect(x.characters[0].facts.map((f) => [f.disclosure, f.truthful, f.revealed_by?.key ?? null])).toEqual([
      ["free", false, null], ["on_confront", true, "E-03"], ["on_confront", true, "E-06"], ["never", true, null]]);
    expect(x.characters[0].appearance).toMatchObject({ hair_style: "short", glasses: false });
    expect(x.characters[1].appearance).toBeNull();
  });
  it("the files for the writers (docs) are the ones tested here, and the rules name every interview voice", async () => {
    for (const f of ["QADIYA_Case_Template.docx", "QADIYA_Case_Example.docx"])
      expect(readFileSync(`docs/${f}`).equals(readFileSync(`tests/importer/template/${f}`)), f).toBe(true);
    const { blocks } = await readDocx(readFileSync("docs/QADIYA_Case_Writing_Rules.docx"));
    const voices = blocks.map((b) => (b.kind === "table" ? "" : b.text)).find((t) => t.startsWith("Voice — "))!;
    const written = voices.split("Another name")[0].match(/[A-Z][a-z]+/g)!.filter((w) => !["Voice", "Male"].includes(w));
    expect(written.sort()).toEqual([...VOICE_NAMES].sort());
  });
  it("the empty template is refused, and the admin is told to fill it in", async () => {
    const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Template.docx"));
    expect(x.issues[0]).toMatchObject({ level: "error", code: "PLACEHOLDER_LEFT" });
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(false);
  });
});
