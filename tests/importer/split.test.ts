import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { readDocx, type Block } from "../../src/importer/read-docx.js";
import { splitDocument, type SplitResult } from "../../src/importer/split.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

// ---------- tiny block builders for hand-made files ----------
let i = 0;
const reset = () => { i = 0; };
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string, bold = false): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });
const typeTable = (type: string) => T([["Field", "Details"], ["Document Type", type]]);

// every block of the input must appear exactly once in the output
function accountedIndexes(r: SplitResult): number[] {
  const out: number[] = r.cover.map((b) => b.index);
  for (const d of [...r.documents, ...r.dividers]) {
    out.push("firstBlock" in d ? d.firstBlock : d.index);
    const head = "head" in d ? d.head : d.blocks;
    out.push(...head.map((b) => b.index));
    for (const s of d.subsections) out.push(s.titleIndex, ...s.blocks.map((b) => b.index));
  }
  return out.sort((a, b) => a - b);
}

describe("splitDocument — QD-001", () => {
  let blocks: Block[] = [];
  let r: SplitResult;
  beforeAll(async () => {
    ({ blocks } = await readDocx(readFileSync(FIXTURE)));
    r = splitDocument(blocks);
  });

  it("has no issues", () => {
    expect(r.issues).toEqual([]);
  });

  it("keeps every block exactly once", () => {
    expect(accountedIndexes(r)).toEqual(blocks.map((b) => b.index));
  });

  it("finds the cover, the index, A1–A13, B1–B9 and the final report", () => {
    expect(r.cover.length).toBeGreaterThan(0);
    expect(r.documents.map((d) => d.no)).toEqual([
      null, "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12", "A13",
      "B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "C1",
    ]);
    expect(r.dividers.map((d) => d.part)).toEqual(["B"]);
  });

  it("puts each document in the right part (B = hidden at start)", () => {
    for (const d of r.documents) expect(d.part).toBe(d.no ? d.no[0] : "A");
  });

  it("classifies every document", () => {
    const kinds = Object.fromEntries(r.documents.map((d) => [d.no ?? "index", d.kind]));
    expect(kinds).toEqual({
      index: "file_index", A1: "incident_report", A2: "persons_register", A3: "scene_report",
      A4: "attendance_log", A5: "exhibit_register", A6: "statements", A7: "autopsy", A8: "digital_report",
      A9: "cctv_report", A10: "social_review", A11: "lab_report", A12: "observations_log", A13: "action_log",
      B1: "statement", B2: "statement", B3: "statement", B4: "scene_report", B5: "vehicle_report",
      B6: "digital_report", B7: "social_review", B8: "statement", B9: "records", C1: "final_report",
    });
    expect(r.documents.filter((d) => d.needsReview).map((d) => d.title)).toEqual(["File Index"]);
  });

  it("cuts statements and the final report into subsections", () => {
    expect(r.documents.find((d) => d.no === "A6")!.subsections.map((s) => s.title)).toEqual([
      "Statement of: Sami Nasser", "Statement of: Laila Haddad", "Statement of: Hiba Saleh",
      "Statement of: Omar Khatib", "Statement of: Karim Abu Ali",
    ]);
    const c = r.documents.find((d) => d.no === "C1")!.subsections.map((s) => s.title);
    expect(c).toContain("2. Persons Charged");
    expect(c).toContain("5. Reconstruction of Events");
    expect(c).toContain("Principal Evidence");
  });

  it("does not treat bold Q/A lines or the confidential stamp as titles", () => {
    const all = r.documents.flatMap((d) => d.subsections.map((s) => s.title));
    expect(all.some((t) => /^Q:/.test(t) || /^CONFIDENTIAL/.test(t))).toBe(false);
  });
});

describe("splitDocument — other ways of writing a file", () => {
  it("works on a file without Word headings (bold lines)", () => {
    reset();
    const blocks = [
      P("NABLUS DISTRICT POLICE", true), P("CASE FILE"),
      P("A1. Occurrence Report", true), P("At 00:18 a call was received."),
      P("A2. Session Notes", true), P("Statement of: Sami Nasser", true), P("I was at my post."),
      P("Q: Where were you?", true), P("A: At home."),
      P("Statement of: Omar Khatib", true), P("I was at home."),
      P("PART C — FINAL INVESTIGATION REPORT", true),
      P("1. Summary of Findings", true), P("Omar Khatib killed Rami Haddad."),
      P("2. Persons Charged", true), P("Omar Khatib — murder."),
      P("3. Reconstruction of Events", true), P("22:58 — rear door opened."),
      P("4. Evidence Supporting the Charges", true), P("E-11 — door log."),
    ];
    const r = splitDocument(blocks);
    expect(r.documents.map((d) => [d.no, d.kind, d.kindSource, d.confidence, d.needsReview])).toEqual([
      ["A1", "incident_report", "title", 0.8, true],
      ["A2", "statements", "content", 0.6, true],
      ["C1", "final_report", "title", 0.8, true],
    ]);
    expect(r.documents[1].subsections.map((s) => s.title)).toEqual(["Statement of: Sami Nasser", "Statement of: Omar Khatib"]);
    expect(r.documents[2].subsections).toHaveLength(4);
    expect(r.issues.map((x) => x.code)).toEqual(["NO_HEADINGS"]);
    expect(accountedIndexes(r)).toEqual(blocks.map((b) => b.index));
  });

  it("reports a missing Part C as an error", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Incident Report"), typeTable("Incident Report")]);
    expect(r.issues.find((x) => x.code === "MISSING_PART_C")?.level).toBe("error");
  });

  it("keeps an unknown document and reports it for review", () => {
    reset();
    const blocks = [P("COVER"), H(1, "A1. Weather Notes"), P("It was raining."), H(1, "PART C — Final Investigation Report"), P("x")];
    const r = splitDocument(blocks);
    const d = r.documents.find((x) => x.no === "A1")!;
    expect(d.kind).toBe("unknown");
    expect(d.head.map((b) => (b as any).text)).toEqual(["It was raining."]);
    expect(r.issues.map((x) => x.code)).toContain("UNCLASSIFIED_DOCUMENT");
  });

  it("prefers the Document Type field over the title", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Night of October 14"), typeTable("Preliminary Autopsy Report"),
                             H(1, "PART C — Final Investigation Report"), P("x")]);
    expect([r.documents[0].kind, r.documents[0].kindSource, r.documents[0].confidence]).toEqual(["autopsy", "document_type", 1]);
  });

  it("does not switch parts on 'Part B' sub-titles inside the File Index", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "File Index"), H(2, "Part B — Supplementary Documents"), T([["No.", "Document"]]),
                             H(1, "A1. Incident Report"), H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.documents.map((d) => [d.no, d.part])).toEqual([[null, "A"], ["A1", "A"], ["C1", "C"]]);
  });

  it("ignores 'Part C' listed in the index of a file without headings (a later A1 proves it is not the real Part C)", () => {
    reset();
    const r = splitDocument([P("COVER"), P("File Index", true), P("Part B — Supplementary Documents", true), P("Part C — Case Closure", true),
      P("A1. Incident Report", true), P("At 00:18 a call was received."),
      P("PART C — FINAL INVESTIGATION REPORT", true), P("1. Summary of Findings", true), P("x"), P("2. Persons Charged", true), P("x"),
      P("3. Reconstruction of Events", true), P("x"), P("4. Evidence Supporting the Charges", true), P("x")]);
    expect(r.documents.map((d) => [d.no, d.part, d.kind])).toEqual([[null, "A", "file_index"], ["A1", "A", "incident_report"], ["C1", "C", "final_report"]]);
    expect(r.issues.map((x) => x.code)).toEqual(["NO_HEADINGS"]);
  });

  it("warns when a document number disagrees with its part", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "B3. Statement of: Nadia Farah"), H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.documents[0].part).toBe("B");
    expect(r.issues.map((x) => x.code)).toContain("PART_MISMATCH");
  });

  it("rejects a duplicate document number", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Incident Report"), H(1, "A1. Autopsy Report"),
                             H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.issues.find((x) => x.code === "DUPLICATE_DOCUMENT_NO")?.level).toBe("error");
  });
});

describe("splitDocument — the solution (Part C) is checked, not assumed", () => {
  const fullReport = () => [
    H(2, "1. Summary of Findings"), P("..."), H(2, "2. Persons Charged"), P("..."),
    H(2, "3. Reconstruction of Events"), P("..."), H(2, "4. Evidence Supporting the Charges"), P("..."),
  ];

  it("does not accept an unknown document in Part C as the solution", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Incident Report"), H(1, "PART C — Miscellaneous"), P("Some notes.")]);
    expect(r.documents.find((d) => d.part === "C")!.kind).toBe("unknown");
    expect(r.issues.find((x) => x.code === "MISSING_FINAL_REPORT")?.level).toBe("error");
  });

  it("recognises a final report by its sections even with another title", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "PART C — Conclusions"), ...fullReport()]);
    const c = r.documents.find((d) => d.part === "C")!;
    expect([c.kind, c.kindSource]).toEqual(["final_report", "content"]);
    expect(r.issues.filter((x) => x.level === "error")).toEqual([]);
  });

  it("rejects a final report that misses required sections", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "PART C — Final Investigation Report"),
                             H(2, "1. Summary of Findings"), P("..."), H(2, "2. Persons Charged"), P("...")]);
    const issue = r.issues.find((x) => x.code === "FINAL_REPORT_INCOMPLETE")!;
    expect(issue.level).toBe("error");
    expect(issue.message).toBe("The Final Investigation Report is missing: Reconstruction of Events, Evidence Supporting the Charges.");
  });

  it("refuses the solution in a part that players can read", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "B9. Final Investigation Report"), ...fullReport(),
                             H(1, "PART C — Final Investigation Report"), ...fullReport()]);
    expect(r.issues.find((x) => x.code === "FINAL_REPORT_OUTSIDE_PART_C")?.level).toBe("error");
  });

  it("rejects two final reports in Part C", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "C1. Final Investigation Report"), ...fullReport(),
                             H(1, "C2. Case Closure"), ...fullReport()]);
    expect(r.issues.map((x) => x.code)).toContain("MULTIPLE_FINAL_REPORTS");
  });
});

describe("splitDocument — uncertain classifications go to the admin", () => {
  it("does not guess from one loose word", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A5. Vehicle Movements Near the Gallery"), P("A white van passed at 22:47."),
                             H(1, "PART C — Final Investigation Report"), P("x")]);
    const d = r.documents.find((x) => x.no === "A5")!;
    expect(d.kind).toBe("unknown");
    expect(d.needsReview).toBe(true);
  });

  it("gives a lower confidence to a single-word title match than to a phrase", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Laboratory"), H(1, "A2. Lab Report — fibres"),
                             H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.documents.slice(0, 2).map((d) => [d.kind, d.confidence])).toEqual([["lab_report", 0.6], ["lab_report", 0.8]]);
  });

  it("matches whole words only", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. What Was Recorded That Night"), H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.documents[0].kind).toBe("unknown");      // "recorded" is not "records"
  });

  it("trusts the file's own Document Type and needs no review then", () => {
    reset();
    const r = splitDocument([P("COVER"), H(1, "A1. Night of October 14"), typeTable("Incident Report"),
                             H(1, "PART C — Final Investigation Report"), P("x")]);
    expect(r.documents[0].needsReview).toBe(false);
  });
});
