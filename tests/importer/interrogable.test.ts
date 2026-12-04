import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { extractionSchema, interrogableOf, type Extraction } from "../../src/importer/schema.js";

/* Who can be interviewed: the admin's choice, else everyone but the victim (case.victim, or the role
   "victim", both confirmed by the admin in the review). Nothing is guessed from a name or free text. */

const docs = {
  "QD-001": "tests/importer/fixtures/QD-001_Police_Case_File.docx",
  example: "tests/importer/template/QADIYA_Case_Example.docx",
};
const x: Record<string, Extraction> = {};

beforeAll(async () => {
  for (const [k, file] of Object.entries(docs)) x[k] = await extractCase(readFileSync(file));
}, 60_000);

const effective = (e: Extraction) => Object.fromEntries(e.persons.map((p) => [p.key, interrogableOf(p, e.case.victim)]));

describe("the importer", () => {
  it.each(Object.keys(docs))("%s: every person comes with interrogable = null (the rule decides, nothing is guessed)", (k) => {
    expect(x[k].case.victim).not.toBeNull();
    for (const p of x[k].persons) expect(p.interrogable).toBeNull();
  });

  it.each(Object.keys(docs))("%s: the victim cannot be interviewed, every other person can", (k) => {
    const e = x[k];
    const all = effective(e);
    expect(all[e.case.victim!]).toBe(false);
    for (const p of e.persons.filter((p) => p.key !== e.case.victim && p.role !== "victim")) expect(all[p.key], p.key).toBe(true);
  });
});

describe("interrogableOf", () => {
  const p = (key: string, role = "suspect", interrogable: boolean | null = null) => ({ key, role, interrogable });

  it("the default follows the victim the admin picks (case.victim)", () => {
    expect(interrogableOf(p("P-01"), "P-01")).toBe(false);
    expect(interrogableOf(p("P-02"), "P-01")).toBe(true);
    // the admin changes the victim to P-02: the defaults follow
    expect(interrogableOf(p("P-01"), "P-02")).toBe(true);
    expect(interrogableOf(p("P-02"), "P-02")).toBe(false);
  });

  it("the role 'victim' (confirmed in the review) is not interviewed either, even if it is not case.victim", () => {
    expect(interrogableOf(p("P-05", "victim"), "P-01")).toBe(false);
    expect(interrogableOf(p("P-05", "victim"), null)).toBe(false);
  });

  it("the admin's own choice wins, and stays when the victim changes", () => {
    expect(interrogableOf(p("P-01", "victim", true), "P-01")).toBe(true);       // a victim who is alive
    expect(interrogableOf(p("P-01", "victim", true), "P-02")).toBe(true);
    expect(interrogableOf(p("P-03", "suspect", false), "P-01")).toBe(false);    // a suspect who will not talk
    expect(interrogableOf(p("P-03", "suspect", false), "P-03")).toBe(false);
  });

  it("an older extraction without the field reads as null: the default", () => {
    const old = structuredClone(x["QD-001"]) as any;
    for (const person of old.persons) delete person.interrogable;
    const parsed = extractionSchema.parse(old);
    for (const person of parsed.persons) expect(person.interrogable).toBeNull();
    expect(effective(parsed)[parsed.case.victim!]).toBe(false);
  });
});
