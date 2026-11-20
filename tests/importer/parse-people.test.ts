import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { readDocx, type Block } from "../../src/importer/read-docx.js";
import { splitDocument, type SplitResult } from "../../src/importer/split.js";
import { parseDate } from "../../src/importer/util/dates.js";
import { NameResolver } from "../../src/importer/util/names.js";
import { parseCover } from "../../src/importer/parse/cover.js";
import { parsePersons, resolveVictim, type PersonsResult } from "../../src/importer/parse/persons.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

let i = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string, bold = false): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });

// ---------------------------------------------------------------- dates
describe("parseDate", () => {
  const ctx = { year: 2026, date: { y: 2026, m: 10, d: 14 } };
  it.each([
    ["October 14, 2026, approx. 22:30 – 23:30", "2026-10-14T22:30:00+03:00", true],
    ["14 October 2026 10:58 pm", "2026-10-14T22:58:00+03:00", false],
    ["14/10/2026 22:47", "2026-10-14T22:47:00+03:00", false],
    ["15/10 03:50", "2026-10-15T03:50:00+03:00", false],         // year from the case
    ["22:58", "2026-10-14T22:58:00+03:00", false],               // day from the context
    ["11 pm", "2026-10-14T23:00:00+03:00", false],
    ["2026-10-14T22:58", "2026-10-14T22:58:00+03:00", false],
    ["November 5, 2026, 12:00", "2026-11-05T12:00:00+02:00", false],  // winter time: +02:00
  ])("%s", (text, iso, approx) => {
    const d = parseDate(text, ctx)!;
    expect(d.iso).toBe(iso);
    expect(d.approx).toBe(approx);
  });

  it("rejects impossible or missing dates", () => {
    expect(parseDate("February 30, 2026")).toBe(null);
    expect(parseDate("hello")).toBe(null);
    expect(parseDate("22:58")).toBe(null);                        // a time without any day context
  });

  it("keeps a day without a time", () => {
    expect(parseDate("12/08/2026")).toEqual({ iso: "2026-08-12T00:00:00+03:00", hasTime: false, approx: false });
  });
});

// ---------------------------------------------------------------- names
describe("NameResolver", () => {
  const r = new NameResolver([
    { key: "P-01", name: "Rami Haddad", aliases: [] }, { key: "P-02", name: "Laila Haddad", aliases: [] },
    { key: "P-04", name: "Omar Khatib", aliases: [] }, { key: "P-05", name: "Karim Abu Ali", aliases: ["K."] },
  ]);
  it.each([
    ["Omar Khatib", "P-04", "exact"], ["omar  KHATIB", "P-04", "exact"], ["K.", "P-05", "alias"],
    ["O. Khatib", "P-04", "initial"], ["Khatib", "P-04", "surname"], ["Abu Ali", "P-05", "surname"],
    ["Mr. Rami", "P-01", "first"], ["Omer Khatib", "P-04", "fuzzy"],
  ])("%s → %s (%s)", (text, key, how) => {
    expect(r.resolve(text)).toMatchObject({ key, how });
  });
  it("refuses to guess between two people", () => {
    expect(r.resolve("Haddad")).toEqual({ key: null, candidates: ["Rami Haddad", "Laila Haddad"] });
  });
  it("does not invent a person", () => {
    expect(r.resolve("Nour Abdallah").key).toBe(null);
  });
});

// ---------------------------------------------------------------- QD-001
describe("cover and persons — QD-001", () => {
  let split: SplitResult;
  let people: PersonsResult;
  beforeAll(async () => {
    split = splitDocument((await readDocx(readFileSync(FIXTURE))).blocks);
    people = parsePersons(split);
  });

  it("reads the cover", () => {
    const c = parseCover(split.cover);
    expect(c).toMatchObject({
      case_number: "QD-001", title: "The Silent Gallery", case_type: "Homicide", priority: "high",
      incident: { iso: "2026-10-14T22:30:00+03:00", approx: true },
      incident_location: "Al-Sakina Gallery of Fine Arts, Riverside District, Nablus",
      official_status: "Active Investigation", file_reference: "NDP-CID-2026-0417", year: 2026, issues: [],
    });
    expect(resolveVictim(c.victim_text, people)).toBe("P-01");
  });

  it("finds all nine people with their own references", () => {
    expect(people.issues).toEqual([]);
    expect(people.persons.map((p) => [p.key, p.name, p.role, p.hidden])).toEqual([
      ["P-01", "Rami Haddad", "victim", false], ["P-02", "Laila Haddad", "suspect", false],
      ["P-03", "Sami Nasser", "suspect", false], ["P-04", "Omar Khatib", "suspect", false],
      ["P-05", "Karim Abu Ali", "suspect", false], ["P-06", "Hiba Saleh", "witness", false],
      ["P-07", "Nadia Farah", "witness", true], ["P-08", "Yousef Darwish", "witness", true],   // only in Part B
      ["P-09", "Fadi Omari", "related", true],                                               // only as a post author
    ]);
  });

  it("separates the stated alibi from the background", () => {
    const omar = people.persons.find((p) => p.key === "P-04")!;
    expect(omar.stated_alibi).toBe("at home in Rafidia during the whole evening.");
    expect(omar.bio).toContain("Recommended to the gallery by Karim Abu Ali");
    expect(omar.bio).not.toContain("alibi");
    expect(omar.age).toBe(38);
  });

  it("reads the known relationships with person keys", () => {
    expect(people.connections.map((c) => [c.person_a, c.person_b])).toEqual([
      ["P-01", "P-02"], ["P-01", "P-03"], ["P-01", "P-06"], ["P-01", "P-04"], ["P-01", "P-05"], ["P-05", "P-04"],
    ]);
  });
});

// ---------------------------------------------------------------- other files
describe("persons — other ways of writing a file", () => {
  const doc = (blocks: Block[], extra: Block[] = []): SplitResult =>
    splitDocument([P("COVER"), H(1, "A2. Persons Involved"), ...blocks, ...extra,
                   H(1, "PART C — Final Investigation Report"), P("x")]);

  it("gives keys itself when the file has no Ref. column, with synonyms for the columns", () => {
    i = 0;
    const r = parsePersons(doc([T([["Full Name", "Role", "Age"], ["Rami Haddad", "Deceased", "52"], ["Omar Khatib", "Suspect", "38"]])]));
    expect(r.persons.map((p) => [p.key, p.role, p.age])).toEqual([["P-01", "victim", 52], ["P-02", "suspect", 38]]);
  });

  it("rejects one reference used for two people", () => {
    i = 0;
    const r = parsePersons(doc([T([["Ref.", "Name", "Status"], ["P-01", "Rami Haddad", "Victim"], ["P-01", "Omar Khatib", "Suspect"]])]));
    expect(r.issues.find((x) => x.code === "DUPLICATE_PERSON_REF")?.level).toBe("error");
    expect(new Set(r.persons.map((p) => p.key)).size).toBe(2);       // the second still gets its own key
  });

  it("adds a witness who appears only in a statement", () => {
    i = 0;
    const blocks = [P("COVER"), H(1, "A2. Persons Involved"), T([["Name", "Status"], ["Rami Haddad", "Victim"]]),
      H(1, "B1. Statement of: Nadia Farah"), T([["Field", "Details"], ["Document Type", "Statement"], ["Status", "Witness"], ["Age", "31"]]),
      P("I left at 19:40."), H(1, "PART C — Final Investigation Report"), P("x")];
    const r = parsePersons(splitDocument(blocks));
    expect(r.persons.find((p) => p.name === "Nadia Farah")).toMatchObject({ role: "witness", age: 31, hidden: true });
  });

  it("asks the admin to confirm a person known only from a post", () => {
    i = 0;
    const blocks = [P("COVER"), H(1, "A10. Social Media Review"), H(2, "Post by: Fadi Omari"), P("Platform: Instagram"),
                    H(1, "PART C — Final Investigation Report"), P("x")];
    const r = parsePersons(splitDocument(blocks));
    expect(r.persons[0]).toMatchObject({ name: "Fadi Omari", role: "related", confidence: 0.6 });
    expect(r.issues.map((x) => x.code)).toContain("NEW_PERSON_FROM_POST");
  });
});
