import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { readDocx, type Block } from "../../src/importer/read-docx.js";
import { splitDocument } from "../../src/importer/split.js";
import { parseEvidence, normCode, type EvidenceResult } from "../../src/importer/parse/evidence.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

let i = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold: false });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });
const FINAL = () => [H(1, "PART C — Final Investigation Report"), H(2, "2. Persons Charged"),
  P("E-07 — The powder PROVES the restorer was there."), P("E-99 — Something only the author knows.")];
const file = (...docs: Block[]) => { const r = splitDocument([P("COVER"), ...docs, ...FINAL()]); i = 0; return r; };

describe("normCode", () => {
  it.each([["E-13", "E-13"], ["E13", "E-13"], ["e 7", "E-07"], ["Exhibit E-013", "E-13"]])("%s → %s", (a, b) => {
    expect(normCode(a)).toBe(b);
  });
});

describe("evidence — QD-001", () => {
  let r: EvidenceResult;
  beforeAll(async () => {
    r = parseEvidence(splitDocument((await readDocx(readFileSync(FIXTURE))).blocks), 2026);
  });
  const ev = (k: string) => r.evidence.find((e) => e.key === k)!;

  it("finds all 25 exhibits, with no issue", () => {
    expect(r.issues).toEqual([]);
    expect(r.evidence.map((e) => e.key)).toEqual(Array.from({ length: 25 }, (_, n) => `E-${String(n + 1).padStart(2, "0")}`));
  });

  it("hides exactly the exhibits that first appear in Part B", () => {
    expect(r.evidence.filter((e) => e.hidden).map((e) => e.key)).toEqual(
      ["E-14", "E-15", "E-16", "E-17", "E-18", "E-19", "E-20", "E-21", "E-22", "E-23", "E-24", "E-25"]);
  });

  it("reads type, collection time (day taken from the report) and file", () => {
    expect(ev("E-13")).toMatchObject({ media_type: "video", collected_at: "2026-10-15T09:15:00+03:00", expected_file: "E-13.mp4" });
    expect(ev("E-15")).toMatchObject({ media_type: "object", collected_at: "2026-10-16T15:20:00+03:00", collected_location: "Cabinet under the sink" });
    expect(ev("E-24").media_type).toBe("digital");
    expect(ev("E-25").media_type).toBe("document");
  });

  it("creates E-14 from the USB report and E-24/E-25 from their titles", () => {
    expect(ev("E-14")).toMatchObject({ title: "black USB flash drive, 16 GB", media_type: "digital", confidence: 0.8 });
    expect(ev("E-14").description).toContain("notes.txt");
    expect(ev("E-24").title).toBe("Call Records of Karim Abu Ali, October 14, 2026");
  });

  it("adds what the reports say about an exhibit to its description", () => {
    expect(ev("E-11").description).toContain("22:58 | Rear loading door | Keypad — MAINTENANCE CODE | Unlock");
    expect(ev("E-13").description).toContain("23:07:14");
    expect(ev("E-17").description).toContain("ABU ALI TRADING CO.");
    expect(ev("E-13").description).not.toContain("[PHOTOGRAPH]");
  });

  it("never copies Part C (the solution) into a description players can read", () => {
    for (const e of r.evidence) {
      expect(e.description ?? "").not.toContain("Principal Evidence");
      expect(e.description ?? "").not.toContain("prove that the painting on the wall is a forgery");
    }
  });

  it("finds both crime scenes", () => {
    expect(r.scenes.map((s) => [s.key, s.title, s.expected_image_file, s.hidden])).toEqual([
      ["main_hall", "Main Exhibition Hall", "scene_main_hall.jpg", false],
      ["workshop", "Restoration Workshop", "scene_workshop.jpg", true],
    ]);
  });
});

describe("evidence — other ways of writing a file", () => {
  it("accepts other column names and code spellings", () => {
    const r = parseEvidence(file(H(1, "A5. Evidence Log"), T([["Item No.", "Item Description", "Category", "Found At"],
      ["E7", "White powder", "Physical", "Floor"], ["E 13", "Street footage", "Video", "Pharmacy"]])), 2026);
    expect(r.evidence.map((e) => [e.key, e.media_type, e.collected_location])).toEqual([
      ["E-07", "object", "Floor"], ["E-13", "video", "Pharmacy"]]);
  });

  it("guesses the type when missing, and says so", () => {
    const r = parseEvidence(file(H(1, "A5. Exhibit Register"), T([["Exhibit", "Description"], ["E-01", "Victim's mobile phone"]])), 2026);
    expect(r.evidence[0]).toMatchObject({ media_type: "digital", confidence: 0.8 });
    expect(r.issues.map((x) => x.code)).toEqual(["GUESSED_MEDIA_TYPE"]);
  });

  it("rejects one code registered twice", () => {
    const r = parseEvidence(file(H(1, "A5. Exhibit Register"),
      T([["Exhibit", "Description", "Type"], ["E-01", "Phone", "Digital"], ["E-01", "Watch", "Object"]])), 2026);
    expect(r.issues.find((x) => x.code === "DUPLICATE_EVIDENCE_CODE")?.level).toBe("error");
  });

  it("warns about a code that is mentioned but never registered", () => {
    const r = parseEvidence(file(H(1, "A5. Exhibit Register"), T([["Exhibit", "Description", "Type"], ["E-01", "Phone", "Digital"]]),
      H(1, "A6. Observations Log"), P("Officer noted E-04 on the desk.")), 2026);
    expect(r.issues.map((x) => x.code)).toContain("UNKNOWN_EVIDENCE_CODE");
  });

  it("keeps Part B text out of an exhibit that players see from the start", () => {
    const r = parseEvidence(file(
      H(1, "A5. Exhibit Register"), T([["Exhibit", "Description", "Type"], ["E-13", "Street footage", "Video"]]),
      H(1, "A9. CCTV Review Report"), H(2, "E-13 — first review"), P("A man leaves at 23:07."),
      H(1, "PART B — Supplementary Documents"),
      H(2, "B2. Enhanced CCTV Report"), T([["Field", "Details"], ["Document Ref.", "DFU-9"], ["Document Type", "Digital Evidence Report"]]),
      H(3, "E-13 — enhanced frame"), P("The jacket patch is clearly visible."),
      H(2, "B3. Exhibit Register — Van"), T([["Exhibit", "Description", "Type"], ["E-21", "Red strap", "Image"]]),
      H(1, "A3. Note about E-21"), H(2, "E-21 — earlier remark"), P("A red strap was mentioned by a witness.")), 2026);
    const e13 = r.evidence.find((e) => e.key === "E-13")!;
    expect(e13.description).toContain("A man leaves at 23:07.");
    expect(e13.description).not.toContain("jacket patch");                    // withheld ...
    expect(e13.description_parts.find((x) => x.hidden)?.text).toContain("jacket patch");   // ... but kept, with its source
    expect(r.issues.find((x) => x.code === "ENRICHMENT_WITHHELD")?.location).toBe("DFU-9");
    const e21 = r.evidence.find((e) => e.key === "E-21")!;                       // hidden exhibit: earlier visible text is fine
    expect(e21.description).toContain("A red strap was mentioned");
  });

  it("decides visibility per source: another Part B document never leaks into a hidden exhibit", () => {
    const r = parseEvidence(file(
      H(1, "PART B — Supplementary Documents"),
      H(2, "B5. Vehicle Examination Report"), T([["Field", "Details"], ["Document Ref.", "CSU-5"], ["Document Type", "Vehicle Examination Report"]]),
      T([["Exhibit", "Description", "Type"], ["E-21", "Red strap", "Image"]]),
      P("E-21 note: found on the rear seat."),
      H(2, "B9. Laboratory Report"), T([["Field", "Details"], ["Document Ref.", "NFL-9"], ["Document Type", "Laboratory Report"]]),
      H(3, "E-21 — fibre analysis"), P("Fibres match the strap in the CCTV frame.")), 2026);
    const e21 = r.evidence.find((e) => e.key === "E-21")!;
    expect(e21.description).toContain("found on the rear seat");               // same document that registered it
    expect(e21.description).not.toContain("Fibres match");                      // B9 is unlocked on its own
    expect(e21.description_parts.map((x) => x.source).sort()).toEqual(["CSU-5", "NFL-9"]);
    expect(r.issues.find((x) => x.code === "ENRICHMENT_WITHHELD")?.location).toBe("NFL-9");
  });

  it("does not create or describe anything from Part C", () => {
    const r = parseEvidence(file(H(1, "A5. Exhibit Register"), T([["Exhibit", "Description", "Type"], ["E-07", "Powder", "Object"]])), 2026);
    expect(r.evidence.map((e) => e.key)).toEqual(["E-07"]);         // E-99 from Part C is not created
    expect(r.evidence[0].description).toBe(null);                   // nor is E-07 described from it
  });
});
