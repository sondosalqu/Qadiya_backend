import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema, type Extraction } from "../../src/importer/schema.js";
import { splitSentences } from "../../src/importer/util/summarize.js";

/* Three cases written from the template outside this code (QD-201 … QD-203).
   Each test here was a real mistake found on them. */
const DIR = "tests/importer/cases/external";
const FILES = ["QD-201_The_Last_Shift", "QD-202_The_Clinic_Archive", "QD-203_The_Rooftop_Signal"];

describe("cases written from the template", () => {
  const x: Record<string, Extraction> = {};
  beforeAll(async () => { for (const f of FILES) x[f] = await extractCase(readFileSync(`${DIR}/${f}.docx`)); });

  it("are accepted with no issue", () => {
    for (const f of FILES) {
      expect(x[f].issues).toEqual([]);
      expect(importReadyExtractionSchema.safeParse(x[f]).success).toBe(true);
    }
  });
  it("a second interview \"(second interview)\" belongs to the same person, not to a new one", () => {
    for (const f of FILES) {
      expect(x[f].persons.some((p) => p.name.includes("("))).toBe(false);
      expect(x[f].persons).toHaveLength(5);
    }
  });
  it("a summary is not cut after a title such as \"Dr.\"", () => {
    expect(x["QD-202_The_Clinic_Archive"].summaries.short_description!.endsWith(" Dr.")).toBe(false);
    expect(splitSentences("He met Dr. Samir Qasem at 19:00. Then he left.")).toEqual(["He met Dr. Samir Qasem at 19:00.", "Then he left."]);
  });
  it("QD-204: a guard log / security report is understood, so the file is accepted", async () => {
    const y = await extractCase(readFileSync(`${DIR}/QD-204_The_Blue_Ledger.docx`));
    expect(y.issues).toEqual([]);
    expect(y.reports.find((r) => r.key === "A7")?.report_type).toBe("security_report");
    expect(importReadyExtractionSchema.safeParse(y).success).toBe(true);
  });
  it("QD-999: line breaks (Shift+Enter), no headings, and a title before a name (\"Statement of Dr. Clara Mercer\")", async () => {
    const y = await extractCase(readFileSync(`${DIR}/QD-999_Complex_Case.docx`));
    expect(y.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(importReadyExtractionSchema.safeParse(y).success).toBe(true);
    expect(y.case.title).toBe("The Silent Shadows of Archive #404");
    expect(y.posts).toHaveLength(1);                                                   // "Post by:" written on a broken line
    expect(y.clue_candidates.map((c) => `${c.key}:${c.importance}`)).toEqual(
      ["CL-E04-E06:critical", "CL-E05:supporting", "CL-POST01:supporting", "CL-E01:red_herring"]);
    expect(y.ground_truth!.eliminated.map((e) => y.persons.find((p) => p.key === e.person)!.name)).toContain("Dr. Clara Mercer");
  });
  it("\"I left at 20:00 and did not return\" is suggested as a lie of the culprit who came back", () => {
    expect(x["QD-201_The_Last_Shift"].suggestions.lies.map((l) => l.claim)).toContain("I left at 20:00 and did not return that night.");
  });
});
