import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import type { Block } from "../../src/importer/read-docx.js";
import { splitDocument } from "../../src/importer/split.js";
import { parseCharacters, revealRefOf, onePerson, type KnownForCharacters } from "../../src/importer/parse/characters.js";
import { parseGroundTruth } from "../../src/importer/parse/ground-truth.js";
import { parseEvidence } from "../../src/importer/parse/evidence.js";
import { parsePersons } from "../../src/importer/parse/persons.js";
import { NameResolver } from "../../src/importer/util/names.js";
import { extractCase } from "../../src/importer/extract.js";
import { extractionSchema, importReadyExtractionSchema } from "../../src/importer/schema.js";

/* Section 8 of Part C: the Character Sheets. Nothing is guessed, nothing ambiguous is chosen,
   and nothing of a sheet reaches another parser. */

let n = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: n++, level, text });
const P = (text: string, bold = false): Block => ({ kind: "paragraph", index: n++, text, style: null, list: false, bold });
const T = (rows: string[][]): Block => ({ kind: "table", index: n++, rows });

const people = [
  { key: "P-01", name: "Saeed Qadri", aliases: [] }, { key: "P-02", name: "Rami Qadri", aliases: ["Ramy Qadri"] },
  { key: "P-03", name: "Hatem Saleh", aliases: [] },
  { key: "P-04", name: "Omar Khatib", aliases: [] }, { key: "P-05", name: "Osama Khatib", aliases: [] },
  { key: "P-06", name: "Sami Nasser", aliases: [] }, { key: "P-07", name: "Sami Nasser", aliases: [] },     // two people, one name
];
const known: KnownForCharacters = {
  people,
  evidence: new Set(["E-01", "E-03", "E-05", "E-06"]),
  posts: [
    { key: "POST-01", author: "P-02", posted_at: "2026-10-20T00:05:00+03:00" },
    { key: "POST-02", author: "P-02", posted_at: "2026-10-20T18:30:00+03:00" },
    { key: "POST-03", author: "P-02", posted_at: "2026-10-21T18:30:00+03:00" },
    { key: "POST-04", author: "P-03", posted_at: "2026-10-19T09:00:00+03:00" },
  ],
  clues: new Set(["CL-E03", "CL-E01-E05", "DEV-LAPTOP-01"]),
  renamedClues: new Map([["CL-E06", "DEV-LAPTOP-01"]]),
};

const HEAD = ["Fact", "Disclosure", "True / Lie", "Revealed By"];
const TITLE = "8. Character Sheets";
const read = (...blocks: Block[]) => {
  const split = splitDocument([P("COVER"), H(1, "PART C — FINAL INVESTIGATION REPORT"), H(2, TITLE), ...blocks]);
  return parseCharacters(split.characterSheets, known, split.misplacedSheets);
};
const facts = (...rows: string[][]) => read(H(3, "Character: Rami Qadri"), T([HEAD, ...rows]));
type Read = ReturnType<typeof parseCharacters>;
// every reason of every rejected item (inside a rejected sheet too), then the warnings
const reasons = (r: Read) => r.rejected.flatMap((q) => [...q.reasons, ...(q.kind === "sheet" ? q.inner.flatMap((n) => n.reasons) : [])]);
const codes = (r: Read) => [...reasons(r), ...r.issues].map((i) => i.code);
const FULL = { personality: null, speaking_style: null, voice_name: null, appearance: null, facts: [] };

describe("a character sheet", () => {
  it("is read: who they are, the voice, the look and what they know", () => {
    const r = read(H(3, "Character: Rami Qadri"),
      T([["Field", "Details"], ["Personality", "Proud and careful."], ["Speaking Style", "Short answers."], ["Voice", "Charon"],
         ["Skin Tone", "#C68642"], ["Hair Style", "Short"], ["Headwear Colour", "—"], ["Glasses", "Yes"]]),
      T([HEAD, ["I was asleep.", "Free", "Lie", "—"], ["I parked in the alley.", "when  confronted", "TRUE", "E-03"], ["I hit him.", "Never", "True", ""], ["", "", "", ""]]));
    expect([r.issues, r.rejected]).toEqual([[], []]);
    expect(r.characters).toEqual([{
      person: "P-02", personality: "Proud and careful.", speaking_style: "Short answers.", voice_name: "Charon",
      appearance: { skin_tone: "#c68642", hair_style: "short", glasses: true },
      facts: [
        { fact: "I was asleep.", disclosure: "free", truthful: false, revealed_by: null },
        { fact: "I parked in the alley.", disclosure: "on_confront", truthful: true, revealed_by: { kind: "evidence", key: "E-03" } },
        { fact: "I hit him.", disclosure: "never", truthful: true, revealed_by: null },
      ],
      source: `C1 > ${TITLE} > Character: Rami Qadri`,
    }]);
  });

  it("everything but the name is optional, and nothing is invented", () => {
    const r = read(H(3, "Character: Hatem Saleh"));
    expect([r.issues, r.rejected]).toEqual([[], []]);
    expect(r.characters[0]).toMatchObject({ person: "P-03", personality: null, speaking_style: null, voice_name: null, appearance: null, facts: [] });
  });

  it.each([
    ["Free", "", "BAD_TRUTH"], ["Free", "—", "BAD_TRUTH"], ["Free", "False", "BAD_TRUTH"], ["Free", "Yes", "BAD_TRUTH"], ["Free", "True / Lie", "BAD_TRUTH"],
    ["", "True", "BAD_DISCLOSURE"], ["On Confront", "True", "BAD_DISCLOSURE"], ["Hidden", "Lie", "BAD_DISCLOSURE"], ["constructor", "True", "BAD_DISCLOSURE"],
  ])("disclosure %j with truth %j is refused: %s", (d, t, code) => {
    const r = facts(["A fact.", d, t, "—"]);
    expect(codes(r)).toEqual([code]);
    expect(r.issues).toEqual([]);                               // not a dismissible issue: a rejected item
    expect(r.characters[0].facts).toEqual([]);                 // never saved with a guessed value
  });

  it("a row without its fact, and a facts table without a column, are errors", () => {
    expect(codes(facts(["—", "Free", "True", "—"]))).toEqual(["FACT_WITHOUT_TEXT"]);
    const r = read(H(3, "Character: Rami Qadri"), T([["Fact", "Disclosure", "Revealed By"], ["A fact.", "Free", "—"]]));
    expect(codes(r)).toEqual(["BAD_FACTS_TABLE"]);
    expect(reasons(r)[0].message).toContain("True / Lie");
  });

  it("an unknown or repeated field is an error; loose text is reported, not lost in silence", () => {
    const r = read(H(3, "Character: Rami Qadri"), T([["Voise", "Charon"], ["Glasses", "Yes"], ["Glasses", "No"]]), P("He is nervous."));
    expect(codes(r)).toEqual(["UNKNOWN_CHARACTER_FIELD", "DUPLICATE_CHARACTER_FIELD", "CHARACTER_TEXT_IGNORED"]);
  });
});

describe("whose sheet it is", () => {
  const name = (t: string) => read(H(3, t));
  it("takes the full name, a spelling the file uses, or initial + surname when only one fits", () => {
    for (const t of ["Rami Qadri", "rami  qadri", "Mr. Rami Qadri", "Ramy Qadri", "R. Qadri"]) expect(onePerson(t, people), t).toEqual({ ok: "P-02" });
  });
  it.each(["Sami Nasser", "O. Khatib", "Khatib", "Sami"])("%s could be two people: refused, not the first one", (t) => {
    const r = name(`Character: ${t}`);
    expect(r.characters).toEqual([]);
    expect(r.issues).toEqual([]);                               // not a dismissible issue: a rejected item
    expect(["AMBIGUOUS_CHARACTER", "UNKNOWN_CHARACTER"]).toContain(reasons(r)[0].code);
  });
  it("two people with one name are named in the message", () => {
    const r = name("Character: Sami Nasser");
    expect(codes(r)).toEqual(["AMBIGUOUS_CHARACTER"]);
    expect(reasons(r)[0].message).toMatch(/P-06.*P-07/);
  });
  it.each(["Rami", "Hatem Salih", "Nobody Known", ""])("%j is not a full name of the file: refused", (t) => {
    const r = name(`Character: ${t}`);
    expect(r.characters).toEqual([]);
    expect(codes(r)).toEqual(["UNKNOWN_CHARACTER"]);
  });
  it("two sheets for one person, an inner title, and a table before any name are errors", () => {
    expect(codes(read(H(3, "Character: Rami Qadri"), H(3, "Character: R. Qadri")))).toEqual(["DUPLICATE_CHARACTER"]);
    expect(codes(read(H(3, "Character: Rami Qadri"), H(4, "Relationships"), P("He killed Saeed.")))).toEqual(["CHARACTER_WITHOUT_NAME", "CHARACTER_TEXT_IGNORED"]);
    expect(codes(read(T([HEAD, ["x", "Free", "True", "—"]])))).toEqual(["CHARACTER_WITHOUT_NAME"]);
  });
});

describe("Revealed By", () => {
  it.each<[string, string, string]>([
    ["E-03", "evidence", "E-03"], ["Exhibit 3", "evidence", "E-03"], ["E3", "evidence", "E-03"], ["E-03 — the alley camera", "evidence", "E-03"],
    ["E-06", "evidence", "E-06"],
    ["POST-01", "post", "POST-01"], ["Post by Rami Qadri (00:05)", "post", "POST-01"], ["Post by Rami Qadri (October 21, 18:30)", "post", "POST-03"],
    ["Post by Hatem Saleh", "post", "POST-04"],
    ["CL-E03", "clue", "CL-E03"], ["CL-E01-E05", "clue", "CL-E01-E05"], ["DEV-LAPTOP-01", "clue", "DEV-LAPTOP-01"], ["CL-E06", "clue", "DEV-LAPTOP-01"],
  ])("%s → %s %s", (text, kind, key) => expect(revealRefOf(text, known)).toEqual({ ok: { kind, key } }));

  it.each([
    ["E-03 and E-01", "REVEAL_SEVERAL_REFS"], ["E-03, POST-01", "REVEAL_SEVERAL_REFS"], ["E-03 — see E-01", "REVEAL_SEVERAL_REFS"],
    ["Post by Rami Qadri (00:05) and Post by Hatem Saleh", "REVEAL_SEVERAL_REFS"], ["CL-E03 / E-01", "REVEAL_SEVERAL_REFS"],
    ["Statement of Hatem Saleh", "REVEAL_STATEMENT"], ["S02", "REVEAL_STATEMENT"],
    ["E-99", "UNKNOWN_REVEAL_REF"], ["POST-09", "UNKNOWN_REVEAL_REF"], ["CL-E99", "UNKNOWN_REVEAL_REF"], ["DEV-USB-01", "UNKNOWN_REVEAL_REF"],
    ["the camera", "UNKNOWN_REVEAL_REF"], ["3", "UNKNOWN_REVEAL_REF"], ["None", "UNKNOWN_REVEAL_REF"],
    ["Post by Nobody Known", "UNKNOWN_REVEAL_REF"],
    ["Post by Rami Qadri", "AMBIGUOUS_REVEAL_REF"],                  // three posts, no time
    ["Post by Rami Qadri (18:30)", "AMBIGUOUS_REVEAL_REF"],          // two posts at that hour
    ["Post by Sami Nasser", "AMBIGUOUS_REVEAL_REF"],                 // two people
    ["Post by Hatem Saleh (23:59)", "UNKNOWN_REVEAL_REF"],           // their only post, but another time
    ["Post by Rami Qadri (last night)", "UNKNOWN_REVEAL_REF"],
  ])("%s → %s", (text, code) => {
    expect(revealRefOf(text, known)).toMatchObject({ fail: { code } });
    const r = facts(["A fact.", "When Confronted", "True", text]);
    expect(codes(r)).toEqual([code]);
    expect(r.issues).toEqual([]);                               // not a dismissible issue: a rejected item
    expect(r.characters[0].facts).toEqual([]);
  });

  it("is needed for When Confronted, and refused for Free and Never", () => {
    expect(codes(facts(["A fact.", "When Confronted", "True", "—"]))).toEqual(["REVEAL_MISSING"]);
    expect(codes(facts(["A fact.", "Free", "True", "E-03"], ["B.", "Never", "Lie", "E-03"]))).toEqual(["REVEAL_NOT_ALLOWED", "REVEAL_NOT_ALLOWED"]);
  });
});

describe("the sheets are kept apart", () => {
  const solution = [
    H(2, "1. Summary of Findings"), P("Rami Qadri killed Saeed Qadri."),
    H(2, "2. Persons Charged"), T([["Person", "Charge", "Role"], ["Rami Qadri", "Murder", "Murderer"]]),
    H(2, "5. Reconstruction of Events"), T([["Seq.", "Time", "Event", "Established By"], ["1", "04:25", "He parks", "E-03"]]),
    H(2, "6. Evidence Supporting the Charges"), P("E-03 — The camera."),
    H(2, "7. Established Relationships"), P("Rami Qadri killed Saeed Qadri (E-03)."),
  ];
  const secret = [
    H(2, TITLE), H(3, "Character: Rami Qadri"), T([HEAD, ["E-77 is hidden in my car.", "Never", "True", "—"]]),
    H(3, "Summary"), P("SECRET summary"), H(3, "Relationships"), P("Hatem Saleh killed Saeed Qadri (E-01)."),
  ];
  const truth = (blocks: Block[]) => parseGroundTruth(splitDocument(blocks), {
    resolver: new NameResolver([...people]), evidence: known.evidence, statements: new Set(), posts: [] });
  const file = (...sections: Block[][]) => [P("COVER"), H(1, "PART C — FINAL INVESTIGATION REPORT"), ...sections.flat()];

  it("titles such as Summary or Relationships inside a sheet never reach the ground truth, wherever section 8 is", () => {
    const plain = truth(file(solution));
    expect(plain.ground_truth!.relationships).toHaveLength(1);
    expect(truth(file(solution, secret))).toEqual(plain);
    expect(truth(file(secret, solution))).toEqual(plain);
  });

  it("a sheet cannot stand in for a missing section of the solution", () => {
    const issues = splitDocument(file(solution.slice(2), secret)).issues;
    expect(issues).toContainEqual(expect.objectContaining({ code: "FINAL_REPORT_INCOMPLETE", message: expect.stringContaining("Summary of Findings") }));
  });

  it("no other parser sees any text of section 8", () => {
    const split = splitDocument(file(solution, secret));
    expect(JSON.stringify([split.documents, split.dividers])).not.toMatch(/E-77|SECRET/);
    expect(parseEvidence(split, 2026).evidence.map((e) => e.key)).not.toContain("E-77");
    expect(parsePersons(split).persons.map((p) => p.name)).not.toContain("Hatem Saleh");
  });

  it("section 8 as a title of its own (heading 1, or numbered C2) is read too, and the report stays whole", () => {
    for (const title of ["8. Character Sheets", "C2. Character Sheets", "CHARACTER SHEETS"]) {
      const split = splitDocument(file(solution, [H(1, title), H(2, "Character: Rami Qadri")]));
      expect(split.documents.map((d) => d.kind), title).toEqual(["final_report"]);
      expect(parseCharacters(split.characterSheets, known).characters.map((c) => c.person), title).toEqual(["P-02"]);
    }
  });

  it("works in a file without Word headings (bold titles)", () => {
    const split = splitDocument([P("COVER"), P("PART C — FINAL INVESTIGATION REPORT", true), P("1. Summary of Findings", true), P("Rami did it."),
      P("8. Character Sheets", true), P("Character: Rami Qadri", true), T([HEAD, ["A.", "Free", "True", "—"]]), P("Character: Hatem Saleh", true)]);
    expect(parseCharacters(split.characterSheets, known).characters.map((c) => [c.person, c.facts.length])).toEqual([["P-02", 1], ["P-03", 0]]);
  });

  it.each(["A", "B"])("in Part %s (players read it) the sheets are an error and their text goes nowhere", (part) => {
    const split = splitDocument([P("COVER"), ...(part === "B" ? [H(1, "PART B — SUPPLEMENTARY DOCUMENTS")] : []),
      H(1, `${part}1. Incident Report`), P("Public text."), ...secret.slice(0, 3), H(1, "PART C — FINAL INVESTIGATION REPORT"), ...solution]);
    expect(split.characterSheets).toEqual([]);
    const read = parseCharacters(split.characterSheets, known, split.misplacedSheets);
    expect(read.characters).toEqual([]);
    expect(read.rejected).toEqual([expect.objectContaining({ kind: "block", original: expect.stringContaining("E-77 is hidden in my car."),
      reasons: [expect.objectContaining({ code: "CHARACTER_SHEETS_OUTSIDE_PART_C" })] })]);
    expect(JSON.stringify(split.documents)).not.toContain("E-77");
  });
});

describe("what is rejected is kept whole", () => {
  const sheet = (...b: Block[]) => read(H(3, "Character: Rami Qadri"), ...b);
  const where = `C1 > ${TITLE} > Character: Rami Qadri`;

  it("a fact: its text, its place, every reason, and only the values that are clear", () => {
    const r = facts(["I sold the car.", "When Confronted", "False", "E-99"], ["I slept.", "Free", "Lie", "—"]);
    expect(r.characters[0].facts.map((f) => f.fact)).toEqual(["I slept."]);
    expect(r.rejected).toEqual([{
      kind: "fact", person: "P-02", removed: false, source: where,
      original: "Fact: I sold the car.\nDisclosure: When Confronted\nTrue / Lie: False\nRevealed By: E-99",
      reasons: [{ code: "BAD_TRUTH", message: expect.stringContaining('"False"') }, { code: "UNKNOWN_REVEAL_REF", message: expect.stringContaining("E-99") }],
      draft: { fact: "I sold the car.", disclosure: "on_confront", truthful: null, revealed_by: null },
    }]);
  });

  it("a value that contradicts another is not guessed: Free with a Revealed By leaves the disclosure open", () => {
    const [q] = facts(["A fact.", "Free", "True", "E-03"]).rejected;
    expect(q).toMatchObject({ kind: "fact", draft: { disclosure: null, truthful: true, revealed_by: null } });
    expect(q.original).toContain("Revealed By: E-03");
  });

  it("a field: its label and its value", () => {
    const r = sheet(T([["Voise", "Charon"], ["Glasses", "Yes"], ["Glasses", "No"], ["", "lost?"]]));
    expect(r.characters[0].appearance).toEqual({ glasses: true });
    expect(r.rejected.map((q) => q.kind === "field" && [q.label, q.value, q.reasons[0].code])).toEqual([
      ["Voise", "Charon", "UNKNOWN_CHARACTER_FIELD"], ["Glasses", "No", "DUPLICATE_CHARACTER_FIELD"], ["", "lost?", "UNKNOWN_CHARACTER_FIELD"]]);
  });

  it("every row of a facts table without a column, or without any titles, is kept", () => {
    const noTruth = sheet(T([["Fact", "Disclosure", "Revealed By"], ["A.", "Free", "—"], ["B.", "When Confronted", "E-03"]]));
    expect(noTruth.characters[0].facts).toEqual([]);
    expect(noTruth.rejected.map((q) => q.kind === "fact" && q.draft)).toEqual([
      { fact: "A.", disclosure: "free", truthful: null, revealed_by: null },
      { fact: "B.", disclosure: "on_confront", truthful: null, revealed_by: { kind: "evidence", key: "E-03" } }]);
    const noTitles = sheet(T([["A.", "Free", "True", "—"], ["B.", "Never", "True", "—"]]));
    expect(noTitles.rejected.map((q) => q.original.split("\n")[0])).toEqual(["Column 1: A.", "Column 1: B."]);
    expect(noTitles.rejected.every((q) => q.kind === "fact" && q.draft.fact === "" && q.draft.disclosure === null)).toBe(true);
    const empty = sheet(T([["Fact", "Disclosure", "Truth"]]));
    expect(empty.rejected).toMatchObject([{ kind: "block", original: "Fact | Disclosure | Truth", reasons: [{ code: "BAD_FACTS_TABLE" }] }]);
  });

  it("a whole sheet: everything in it is read and waits for the person", () => {
    const r = read(H(3, "Character: Sami Nasser"), T([["Personality", "Quiet."], ["Mood", "Sad"]]), T([HEAD, ["A.", "Free", "True", "—"], ["B.", "Free", "Maybe", "—"]]));
    expect(r.characters).toEqual([]);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]).toMatchObject({ kind: "sheet", name: "Sami Nasser", reasons: [{ code: "AMBIGUOUS_CHARACTER" }],
      sheet: { ...FULL, personality: "Quiet.", facts: [{ fact: "A.", truthful: true }] },
      inner: [{ kind: "field", person: null, label: "Mood" }, { kind: "fact", person: null, draft: { fact: "B.", truthful: null } }] });
    for (const t of ["Character: Sami Nasser", "Personality | Quiet.", "B. | Free | Maybe | —"]) expect(r.rejected[0].original).toContain(t);
  });

  it("the second sheet of a person, and tables before any name, are whole sheets too", () => {
    const two = read(H(3, "Character: Rami Qadri"), H(3, "Character: R. Qadri"), T([HEAD, ["A.", "Free", "True", "—"]]));
    expect(two.rejected).toMatchObject([{ kind: "sheet", reasons: [{ code: "DUPLICATE_CHARACTER" }], sheet: { facts: [{ fact: "A." }] } }]);
    const none = read(T([["Personality", "Quiet."]]), T([HEAD, ["A.", "Free", "True", "—"]]));
    expect(none.rejected).toMatchObject([{ kind: "sheet", name: "", sheet: { personality: "Quiet.", facts: [{ fact: "A." }] } }]);
  });

  it("a column of the author's own is reported, not lost in silence", () => {
    const r = sheet(T([[...HEAD, "Notes"], ["A.", "Free", "True", "—", "check this"]]));
    expect(r.characters[0].facts).toHaveLength(1);
    expect(r.issues).toEqual([expect.objectContaining({ level: "warning", code: "CHARACTER_TEXT_IGNORED", message: expect.stringContaining("check this") })]);
  });
});

describe("the gate with rejected items", () => {
  it("stays closed while one is open, even with no issue left; opens when it is removed on purpose", async () => {
    const x: any = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
    const [q] = facts(["A fact.", "Free", "Maybe", "—"]).rejected;
    const gate = (rejected: unknown[]) => importReadyExtractionSchema.safeParse({ ...x, issues: [], characters_rejected: rejected }).success;
    expect([gate([]), gate([q]), gate([{ ...q, removed: true }]), gate([{ ...q, removed: true }, q])]).toEqual([true, false, true, false]);
    expect(gate([{ ...q, removed: true, reasons: [] }])).toBe(false);      // its reasons cannot be dropped
    expect(gate([{ ...q, removed: true, original: "" }])).toBe(false);     // nor its text
    const { characters_rejected: _r, ...older } = x;
    expect(importReadyExtractionSchema.parse(older).characters_rejected).toEqual([]);
  });
});

describe("the extraction with characters", () => {
  const example = () => extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
  const paths = (x: unknown) => {
    const r = importReadyExtractionSchema.safeParse(x);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("an older request without the field is accepted, with no characters", async () => {
    const { characters: _c, ...old } = await example();
    expect(extractionSchema.parse(old).characters).toEqual([]);
    expect(paths(old)).toEqual([]);
  });

  it("a changed request cannot name a person, an exhibit, a post or a clue that does not exist", async () => {
    const x = await example();
    const at = "characters.0.facts.1.revealed_by.key";
    for (const revealed_by of [{ kind: "evidence", key: "E-99" }, { kind: "post", key: "POST-99" }, { kind: "clue", key: "CL-MADEUP" }]) {
      const bad: any = structuredClone(x); bad.characters[0].facts[1].revealed_by = revealed_by;
      expect(paths(bad), revealed_by.key).toEqual([at]);
    }
    const who: any = structuredClone(x); who.characters[0].person = "P-99";
    expect(paths(who)).toEqual(["characters.0.person"]);
    const twice: any = structuredClone(x); twice.characters[1].person = twice.characters[0].person;
    expect(paths(twice)).toEqual(["characters.1.person"]);
  });

  it("a changed request cannot drop the truth or break the reveal rule", async () => {
    const x = await example();
    const change = (f: (fact: any) => void, j: number) => { const y: any = structuredClone(x); f(y.characters[0].facts[j]); return paths(y); };
    expect(change((f) => { delete f.truthful; }, 0)).toEqual(["characters.0.facts.0.truthful"]);
    expect(change((f) => { f.revealed_by = null; }, 1)).toEqual(["characters.0.facts.1.revealed_by"]);
    expect(change((f) => { f.revealed_by = { kind: "evidence", key: "E-03" }; }, 0)).toEqual(["characters.0.facts.0.revealed_by"]);
    expect(change((f) => { f.revealed_by = { kind: "statement", key: "S01" }; }, 1)).not.toEqual([]);
  });
});
