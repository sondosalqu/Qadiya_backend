import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { readDocx, type Block } from "../../src/importer/read-docx.js";
import { splitDocument } from "../../src/importer/split.js";
import { parseCover } from "../../src/importer/parse/cover.js";
import { parsePersons } from "../../src/importer/parse/persons.js";
import { parseEvidence } from "../../src/importer/parse/evidence.js";
import { parseDocuments } from "../../src/importer/parse/documents.js";
import { parseGroundTruth, type GroundTruthResult, type KnownItems } from "../../src/importer/parse/ground-truth.js";
import { NameResolver } from "../../src/importer/util/names.js";
import { dayOf } from "../../src/importer/util/dates.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

let i = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold: false });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });

const known = (): KnownItems => ({
  resolver: new NameResolver([
    { key: "P-01", name: "Rami Haddad", aliases: [] }, { key: "P-02", name: "Laila Haddad", aliases: [] },
    { key: "P-04", name: "Omar Khatib", aliases: [] }, { key: "P-05", name: "Karim Abu Ali", aliases: [] },
  ]),
  evidence: new Set(["E-11", "E-13", "E-15", "E-21"]),
  statements: new Set(["S03"]),
  posts: [{ key: "POST-01", author: "P-02", posted_at: "2026-10-14T19:00:00+03:00" },
          { key: "POST-02", author: "P-02", posted_at: "2026-10-14T22:40:00+03:00" }],
});

// a Part C made of the given sections (each: [title, ...blocks])
const report = (...sections: [string, ...Block[]][]) => {
  const blocks = [P("COVER"), H(1, "PART C — Final Investigation Report"),
                  ...sections.flatMap(([title, ...b]) => [H(2, title), ...b])];
  const r = parseGroundTruth(splitDocument(blocks), known());
  i = 0;
  return r;
};
const minimal = (): [string, ...Block[]][] => [
  ["1. Summary of Findings", P("Omar Khatib killed Rami Haddad.")],
  ["2. Persons Charged", T([["Person", "Charge", "Role"], ["Omar Khatib", "Murder", "Murderer"]])],
  ["5. Reconstruction of Events", T([["Seq.", "Time", "Event", "Established By"], ["1", "22:58", "Door opened", "E-11"]])],
  ["6. Evidence Supporting the Charges", P("E-11 — The door log.")],
];
const codes = (r: GroundTruthResult) => r.issues.map((x) => x.code);

describe("ground truth — QD-001", () => {
  let r: GroundTruthResult;
  beforeAll(async () => {
    const split = splitDocument((await readDocx(readFileSync(FIXTURE))).blocks);
    const cover = parseCover(split.cover);
    const people = parsePersons(split);
    const docs = parseDocuments(split, people.resolver, { year: 2026, date: dayOf(cover.opened!.iso) });
    r = parseGroundTruth(split, {
      resolver: people.resolver,
      evidence: new Set(parseEvidence(split, 2026).evidence.map((e) => e.key)),
      statements: new Set(docs.statements.map((s) => s.key)),
      posts: docs.posts,
    });
  });
  const g = () => r.ground_truth!;

  it("reads the whole report with no issue", () => {
    expect(r.issues.map((i) => [i.level, i.code, i.location])).toEqual([["warning", "UNKNOWN_PART_C_SECTION", "C1 > 8. Recommendation"]]);
    expect(g().narrative.startsWith("The investigation established that Karim Abu Ali")).toBe(true);
  });

  it("finds the two culprits and their roles", () => {
    expect(g().culprits.map((c) => [c.person, c.role])).toEqual([["P-04", "Murderer"], ["P-05", "Accomplice"]]);
  });

  it("finds the eliminated people and the proofs that cleared them", () => {
    expect(g().eliminated.map((e) => [e.person, e.established_by.map((x) => x.key)])).toEqual([
      ["P-02", ["POST-02"]], ["P-03", ["E-13", "S07", "POST-05"]], ["P-06", ["E-11", "POST-04"]],
      ["P-07", ["S08", "POST-06"]], ["P-08", ["S09"]],
    ]);
  });

  it("reads the true timeline, each event with exactly one proof", () => {
    expect(g().timeline.map((t) => `${t.seq} ${t.time} ${t.established_by.key}`)).toEqual([
      "1 20:30 S03", "2 22:16 E-14", "3 22:41 E-01", "4 22:44 E-24", "5 22:47 E-22",
      "6 22:58 E-10", "7 23:00 E-15", "8 23:07 E-13", "9 23:12 E-11", "10 23:21 E-24",
    ]);
  });

  it("reads the relationships as person → verb → person or object", () => {
    expect(g().relationships).toEqual([
      { from: "P-04", verb: "killed", to: { kind: "person", key: "P-01" }, evidence: "E-15" },
      { from: "P-05", verb: "paid", to: { kind: "person", key: "P-04" }, evidence: "E-25" },
      { from: "P-04", verb: "forged", to: { kind: "object", name: "the painting" }, evidence: "E-16" },
      { from: "P-05", verb: "organized", to: { kind: "object", name: "the shipment of the original painting" }, evidence: "E-17" },
      { from: "P-01", verb: "discovered", to: { kind: "object", name: "the forgery" }, evidence: "E-14" },
      { from: "P-01", verb: "informed", to: { kind: "person", key: "P-05" }, evidence: "E-24" },
    ]);
  });

  it("INFERS the clues and their importance from the way the report lists them", () => {
    const imp = (k: string) => r.clue_candidates.find((c) => c.key === k)?.importance;
    expect(r.clue_candidates.filter((c) => c.importance === "critical").map((c) => c.key))
      .toEqual(["CL-E11", "CL-E14", "CL-E13-E21", "CL-E16-E12", "CL-E17", "CL-E24"]);
    expect(imp("CL-E22")).toBe("supporting");          // parking ticket: corroborating
    expect(imp("CL-POST03")).toBe("supporting");       // Karim's empty-frame post
    expect(r.clue_candidates.filter((c) => c.importance === "red_herring").map((c) => c.key))
      .toEqual(["CL-E02", "CL-E03", "CL-E06"]);        // watch, lipstick glass, guestbook
  });
});

describe("ground truth — mistakes in the report are caught", () => {
  it("accepts a minimal but complete report", () => {
    const r = report(...minimal());
    expect(r.issues).toEqual([]);
    expect(r.clue_candidates.map((c) => [c.key, c.importance])).toEqual([["CL-E11", "critical"]]);   // no principal/corroborating split → critical
  });

  it("rejects a charged person who does not exist", () => {
    const s = minimal(); s[1] = ["2. Persons Charged", T([["Person", "Charge"], ["Nour Abdallah", "Murder"]])];
    expect(codes(report(...s))).toEqual(["UNKNOWN_CULPRIT", "NO_CULPRIT"]);
  });

  it("rejects a person who is both charged and eliminated", () => {
    expect(codes(report(...minimal(), ["3. Persons Eliminated", T([["Person", "Reason", "Established By"], ["Omar Khatib", "alibi", "E-13"]])])))
      .toEqual(["CHARGED_AND_ELIMINATED"]);
  });

  it("rejects proof that refers to an exhibit that does not exist", () => {
    const s = minimal(); s[3] = ["6. Evidence Supporting the Charges", P("E-99 — A secret exhibit.")];
    expect(codes(report(...s))).toContain("UNKNOWN_EVIDENCE_IN_SOLUTION");
  });

  it("rejects a timeline event without proof, and a report without a timeline table", () => {
    const s = minimal(); s[2] = ["5. Reconstruction of Events", T([["Time", "Event", "Established By"], ["23:00", "The blow", "the detective's feeling"]])];
    expect(codes(report(...s))).toContain("TIMELINE_WITHOUT_PROOF");
    const s2 = minimal(); s2[2] = ["5. Reconstruction of Events", P("At 23:00 he struck.")];
    expect(codes(report(...s2))).toContain("NO_TIMELINE_TABLE");
  });

  it("reads persons charged written as lines instead of a table", () => {
    const s = minimal(); s[1] = ["2. Persons Charged", P("Omar Khatib — murder of Rami Haddad"), P("Karim Abu Ali — accomplice to murder")];
    expect(report(...s).ground_truth!.culprits.map((c) => [c.person, c.role])).toEqual([["P-04", "Murderer"], ["P-05", "Accomplice"]]);
  });

  it("picks the right post when a person wrote several", () => {
    const r = report(...minimal(), ["3. Persons Eliminated", T([["Person", "Reason", "Established By"], ["Laila Haddad", "at a wedding", "Post by Laila Haddad (22:40)"]])]);
    expect(r.ground_truth!.eliminated[0].established_by).toEqual([{ kind: "post", key: "POST-02" }]);
  });

  it("keeps an exhibit critical when it is listed as principal AND corroborating", () => {
    const s = minimal(); s[3] = ["6. Evidence Supporting the Charges"];
    const r = report(...s, ["Principal Evidence", P("E-13 and E-21 — The strap matches.")],
                           ["Corroborating Evidence", P("E-13 and E-21 — Same strap again."), P("E-15 — The weapon.")]);
    expect(r.clue_candidates.map((c) => [c.key, c.importance])).toEqual([["CL-E13-E21", "critical"], ["CL-E15", "supporting"]]);
  });
});
