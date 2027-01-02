import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell } from "docx";
import { extractCase } from "../../src/importer/extract.js";
import { extractionSchema, importReadyExtractionSchema, type Extraction } from "../../src/importer/schema.js";
import { textRank } from "../../src/importer/util/summarize.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

const row = (...cells: string[]) => new TableRow({ children: cells.map((c) => new TableCell({ children: [new Paragraph(c)] })) });
const docx = (children: (Paragraph | Table)[]) => Packer.toBuffer(new Document({ sections: [{ children }] }));

describe("textRank", () => {
  const text = "The gallery director was found dead in the main hall. " +
    "The main hall of the gallery was locked from the inside. " +
    "Lunch was served at noon to the school group. " +
    "The director had examined the painting in the main hall before he was found dead.";
  it("keeps the most central sentences, in their original order", () => {
    const two = textRank(text, 2);
    expect(two).toHaveLength(2);
    expect(two).not.toContain("Lunch was served at noon to the school group.");
    expect(text.indexOf(two[0])).toBeLessThan(text.indexOf(two[1]));
  });
  it("returns everything when there is less than asked", () => {
    expect(textRank("Only one sentence is written here.", 3)).toEqual(["Only one sentence is written here."]);
  });
});

describe("extractCase — QD-001, end to end", () => {
  let x: Extraction;
  beforeAll(async () => {
    x = await extractCase(readFileSync(FIXTURE));
  });

  it("produces a valid extraction that the import gate accepts", () => {
    expect(extractionSchema.safeParse(x).success).toBe(true);
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(true);
    expect(x.issues.map((i) => [i.code, i.location])).toEqual([["UNKNOWN_PART_C_SECTION", "C1 > 8. Recommendation"]]);   // no reader for it: the admin confirms
    expect(x.unclassified).toEqual([]);
  });

  it("extracts the whole case", () => {
    expect(x.case).toMatchObject({ case_number: "QD-001", title: "The Silent Gallery", priority: "high", victim: "P-01" });
    expect({
      persons: x.persons.length, connections: x.connections.length, scenes: x.scenes.length, evidence: x.evidence.length,
      statements: x.statements.length, reports: x.reports.length, observations: x.observations.length, posts: x.posts.length,
      culprits: x.ground_truth!.culprits.length, timeline: x.ground_truth!.timeline.length, clues: x.clue_candidates.length,
    }).toEqual({
      persons: 9, connections: 6, scenes: 2, evidence: 25, statements: 9, reports: 12, observations: 6, posts: 6,
      culprits: 2, timeline: 10, clues: 18,
    });
  });

  it("writes summaries made only of sentences of the incident report", () => {
    expect(x.summaries.initial_brief!.startsWith("At 00:18 on October 15, 2026")).toBe(true);
    for (const s of [x.summaries.short_description!, ...x.summaries.summary_text!.split(/(?<=\.)\s+/)])
      expect(x.summaries.initial_brief!.replace(/\n/g, " ")).toContain(s);
  });

  it("dates every document from the File Index", () => {
    expect(x.documents.find((d) => d.no === "B8")).toMatchObject({ part: "B", date_added: "17/10/2026" });
  });

  it("suggests the lies of Omar and Sami, but not Karim's true 'I was at home'", () => {
    const lies = x.suggestions.lies.map((l) => `${l.statement}: ${l.claim}`);
    expect(lies).toContain("S04: I did not go out.");
    expect(lies).toContain("S01: I never left my post.");
    expect(lies.some((l) => l.startsWith("S05"))).toBe(false);
  });

  it("suggests the two lab comparisons", () => {
    expect(x.suggestions.lab_pairs.map((p) => [p.a.key, p.b.key, p.clue])).toEqual([
      ["E-13", "E-21", "CL-E13-E21"], ["E-16", "E-12", "CL-E16-E12"],
    ]);
  });

  it("leaks nothing of the solution into what players can read", () => {
    const { ground_truth, clue_candidates, suggestions, issues, ...playerSide } = x;
    const visible = JSON.stringify(playerSide);
    for (const secret of ["Persons Charged", "Accomplice to murder", "Principal Evidence", "corresponds to the strap", "Murderer"])
      expect(visible).not.toContain(secret);
  });
});

describe("extractCase — QD-002, a second case written in another style", () => {
  // cover as lines, no index, "A1)" numbering, no Ref. column, codes "E1", details as lines,
  // autopsy without a header table, "Case Closure Report" with other section names,
  // proofs like "Statement of Fares Odeh"
  let x: Extraction;
  beforeAll(async () => {
    x = await extractCase(readFileSync("tests/importer/fixtures/QD-002_The_Olive_Press.docx"));
  });

  it("is accepted by the import gate with no issue", () => {
    expect(x.issues).toEqual([]);
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(true);
  });

  it("reads the case, the people and the exhibits", () => {
    expect(x.case).toMatchObject({ case_number: "QD-002", title: "The Olive Press", priority: "critical", victim: "P-01",
                                   incident_at: "2026-10-28T06:45:00+02:00" });   // winter time already started
    expect(x.persons.map((p) => [p.key, p.name, p.role, p.hidden])).toEqual([
      ["P-01", "Yusuf Barakat", "victim", false], ["P-02", "Tamer Barakat", "suspect", false],
      ["P-03", "Nidal Qasrawi", "suspect", false], ["P-04", "Fares Odeh", "witness", false], ["P-05", "Rasha Khalil", "witness", true],
    ]);
    expect(x.evidence.map((e) => `${e.key}:${e.media_type}${e.hidden ? ":hidden" : ""}`)).toEqual([
      "E-01:object", "E-02:object", "E-03:video", "E-04:object", "E-05:digital",
      "E-06:document:hidden", "E-07:object:hidden", "E-08:document:hidden",
    ]);
    expect(x.statements.map((s) => [s.key, s.person, s.format, s.source])).toEqual([
      ["S01", "P-02", "narrative", "Det. Lina Hamdan"], ["S02", "P-03", "qa", "Det. Lina Hamdan"],
      ["S03", "P-04", "narrative", "Cpl. Ihab Saadi"], ["S04", "P-05", "narrative", "Det. Lina Hamdan"],
    ]);
  });

  it("finds the solution and infers the clues", () => {
    const g = x.ground_truth!;
    expect(g.culprits.map((c) => c.person)).toEqual(["P-03"]);
    expect(g.timeline.map((t) => `${t.time} ${t.established_by.key}`)).toEqual(
      ["06:28 E-03", "06:35 E-02", "06:41 E-03", "06:50 E-01", "07:40 S03"]);   // "Statement of Fares Odeh" → S03
    expect(x.clue_candidates.map((c) => `${c.key}:${c.importance}`)).toEqual(
      ["CL-E03:critical", "CL-E02-E06:critical", "CL-E07:critical", "CL-E08:critical", "CL-E04:red_herring"]);
    expect(x.suggestions.lab_pairs.map((p) => p.clue)).toEqual(["CL-E02-E06"]);
    expect(x.suggestions.lies.map((l) => l.claim)).toContain("I did not come earlier.");
  });
});

describe("extractCase — a file that cannot be imported yet", () => {
  it("still returns a full report of what is wrong", async () => {
    const buf = await docx([
      new Paragraph("CASE FILE"), new Paragraph("\"The Empty Room\""),
      new Table({ rows: [row("Field", "Details"), row("Case Number", "QD-002"), row("Priority", "Low")] }),
      new Paragraph({ text: "A1. Incident Report", heading: HeadingLevel.HEADING_1 }),
      new Paragraph("At 09:00 a body was found."),
    ]);
    const x = await extractCase(buf);
    expect(extractionSchema.safeParse(x).success).toBe(true);           // same shape as always
    expect(x.ground_truth).toBe(null);
    expect(x.issues.map((i) => i.code)).toContain("MISSING_PART_C");
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(false);  // ... but the gate refuses it
  });

  it("refuses a file that is not a Word document before reading anything", async () => {
    await expect(extractCase(Buffer.from("not a docx"))).rejects.toThrow();
  });
});
