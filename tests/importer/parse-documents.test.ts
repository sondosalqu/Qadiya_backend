import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { readDocx, type Block } from "../../src/importer/read-docx.js";
import { splitDocument } from "../../src/importer/split.js";
import { parseCover } from "../../src/importer/parse/cover.js";
import { parsePersons } from "../../src/importer/parse/persons.js";
import { parseDocuments, type DocumentsResult } from "../../src/importer/parse/documents.js";
import { dayOf } from "../../src/importer/util/dates.js";
import { NameResolver } from "../../src/importer/util/names.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

let i = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string, bold = false): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });
const resolver = () => new NameResolver([
  { key: "P-01", name: "Rami Haddad", aliases: [] }, { key: "P-03", name: "Sami Nasser", aliases: [] },
  { key: "P-04", name: "Omar Khatib", aliases: [] },
]);
const run = (...docs: Block[]) => {
  const split = splitDocument([P("COVER"), ...docs, H(1, "PART C — Final Investigation Report"), H(2, "2. Persons Charged"),
                               P("Omar Khatib — the murderer (secret).")]);
  i = 0;
  return parseDocuments(split, resolver(), { year: 2026, date: { y: 2026, m: 10, d: 15 } });
};

describe("documents — QD-001", () => {
  let r: DocumentsResult;
  beforeAll(async () => {
    const split = splitDocument((await readDocx(readFileSync(FIXTURE))).blocks);
    const cover = parseCover(split.cover);
    r = parseDocuments(split, parsePersons(split).resolver, { year: 2026, date: dayOf(cover.opened!.iso) });
  });

  it("has no issues and nothing unclassified", () => {
    expect(r.issues).toEqual([]);
    expect(r.unclassified).toEqual([]);
  });

  it("finds the nine statements with their own keys, people and types", () => {
    expect(r.statements.map((s) => [s.key, s.person, s.type, s.format, s.hidden])).toEqual([
      ["S01", "P-03", "suspect_initial", "narrative", false], ["S02", "P-02", "suspect_initial", "narrative", false],
      ["S03", "P-06", "witness", "narrative", false], ["S04", "P-04", "suspect_initial", "qa", false],
      ["S05", "P-05", "suspect_initial", "qa", false], ["S06", "P-06", "witness", "qa", true],
      ["S07", "P-03", "other", "qa", true],                                   // a revised statement is not an initial one
      ["S08", "P-07", "witness", "narrative", true], ["S09", "P-08", "witness", "qa", true],
    ]);
  });

  it("keeps only what the person said", () => {
    const omar = r.statements.find((s) => s.key === "S04")!;
    expect(omar.recorded_at).toBe("2026-10-15T10:30:00+03:00");
    expect(omar.source).toBe("Det. Insp. Nour Abdallah, Badge #3092");
    expect(omar.text).toContain("Q: Did you go out at any time?\nA: No. I did not go out.");
    for (const s of r.statements) {
      expect(s.text).not.toContain("right to remain silent");      // rights notice
      expect(s.text).not.toContain("declare that this statement"); // declaration
      expect(s.text).not.toContain("Signed:");
    }
    expect(r.statements.find((s) => s.key === "S01")!.text.startsWith("I started my shift")).toBe(true);   // quotes removed
  });

  it("turns the A/B reports into readable reports, without their header table", () => {
    expect(r.reports.map((x) => [x.key, x.report_type, x.hidden])).toEqual([
      ["NDP-PT04-2026-2281", "incident_report", false], ["CSU-2026-1187", "scene_report", false],
      ["CSU-2026-1187-L", "attendance_log", false], ["NFMC-2026-0893", "autopsy", false],
      ["DFU-2026-0352", "digital_report", false], ["NDP-PT07-2026-0119", "cctv_report", false],
      ["NFL-2026-0611", "lab_report", false], ["NDP-CID-2026-0417-AL", "action_log", false],
      ["CSU-2026-1201", "scene_report", true], ["CSU-2026-1204", "vehicle_report", true],
      ["DFU-2026-0361", "digital_report", true], ["NDP-CID-2026-0417-R1", "records", true],
    ]);
    const autopsy = r.reports.find((x) => x.report_type === "autopsy")!;
    expect(autopsy).toMatchObject({ author: "Dr. Samar Odeh, Forensic Pathologist", report_date: "2026-10-15T14:00:00+03:00" });
    expect(autopsy.content).toContain("calcium sulfate (gesso)");
    expect(autopsy.content).not.toContain("Document Ref.");
  });

  it("reads the observations log with the day the file was opened", () => {
    expect(r.observations).toHaveLength(6);
    expect(r.observations[0]).toMatchObject({ logged_at: "2026-10-15T00:31:00+03:00", location: "Gallery lobby", source: "Sgt. K. Mansour #4471" });
  });

  it("reads the six posts, their authors, tags and pictures", () => {
    expect(r.posts.map((p) => [p.key, p.author, p.tagged, p.expected_image_file, p.hidden])).toEqual([
      ["POST-01", "P-04", [], "post_omar_khatib.jpg", false], ["POST-02", "P-02", [], "post_laila_haddad.jpg", false],
      ["POST-03", "P-05", [], "post_karim_abu_ali.jpg", false], ["POST-04", "P-06", [], "post_hiba_saleh.jpg", false],
      ["POST-05", "P-09", ["P-03"], "post_fadi_omari.jpg", true], ["POST-06", "P-07", ["P-01", "P-06"], "post_nadia_farah.jpg", true],
    ]);
    expect(r.posts[0]).toMatchObject({ platform: "Instagram", posted_at: "2026-10-14T08:30:00+03:00", caption: "Long day at the studio 🎨" });
    expect(r.posts[0].image_description).toContain("olive-green work jacket");
  });

  it("never reads Part C", () => {
    const all = JSON.stringify(r);
    expect(all).not.toContain("Persons Charged");
    expect(all).not.toContain("Principal Evidence");
  });
});

describe("documents — other ways of writing a file", () => {
  it("rejects a statement of an unknown person", () => {
    const r = run(H(1, "A6. Statement of: Nour Abdallah"), P("I saw nothing."));
    expect(r.issues.find((x) => x.code === "UNKNOWN_STATEMENT_PERSON")?.level).toBe("error");
    expect(r.statements).toEqual([]);
  });

  it("gives statement keys itself when there is no reference, and finds the person by a short name", () => {
    const r = run(H(1, "A6. Statements"), H(2, "Statement of: Mr. Sami"), P("\"I was at my post.\""),
                  H(2, "Statement of: O. Khatib"), P("Q: Where were you?"), P("A: At home."), P("Q: Alone?"), P("A: Yes."));
    expect(r.statements.map((s) => [s.key, s.person, s.format, s.text])).toEqual([
      ["S01", "P-03", "narrative", "I was at my post."],
      ["S02", "P-04", "qa", "Q: Where were you?\nA: At home.\nQ: Alone?\nA: Yes."],
    ]);
    expect(r.statements[1].confidence).toBe(0.9);
  });

  it("links an observation to the exhibit it mentions", () => {
    const r = run(H(1, "A12. Observations Log"), T([["Time", "Place", "Note"], ["01:05", "Rear door", "Fibres seen, logged as E-08."]]));
    expect(r.observations[0]).toMatchObject({ logged_at: "2026-10-15T01:05:00+03:00", related_evidence: "E-08" });
  });

  it("warns about a tagged name that is not a known person", () => {
    const r = run(H(1, "A10. Social Media Review"), H(2, "Post by: Omar Khatib"), P("Tagged: Sami Nasser, Lina Saad"));
    expect(r.posts[0].tagged).toEqual(["P-03"]);
    expect(r.issues.map((x) => x.code)).toEqual(["UNRESOLVED_TAG"]);
  });

  it("lists a document nobody could classify, but never one from Part C", () => {
    const r = run(H(1, "A4. Weather on the night"), P("It rained after 23:00."));
    expect(r.unclassified).toEqual([{ heading: "Weather on the night", text: "It rained after 23:00.", location: "A4" }]);
  });
});
