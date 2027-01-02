import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { compareCases, type Change } from "../../src/importer/changes.js";
import type { Extraction } from "../../src/importer/schema.js";
import { FAULTY, withCharacterSheets } from "./faulty-characters.js";

/* What the server finds different between the Word file and the case to be saved. */
let x0: Extraction, f0: Extraction;
beforeAll(async () => {
  x0 = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
  f0 = await extractCase(await withCharacterSheets(FAULTY));
});
const diff = (change: (x: any) => void, from = x0) => { const x: any = structuredClone(from); change(x); return compareCases(from, x); };
const short = (c: Change) => [c.kind, c.section, c.approval];
const one = (change: (x: any) => void, from = x0) => { const { changes } = diff(change, from); expect(changes.map((c) => c.what), JSON.stringify(changes)).toHaveLength(1); return changes[0]; };

describe("nothing changed", () => {
  it("no change, whatever the order of the keys", () => {
    expect(compareCases(x0, x0).changes).toEqual([]);
    const reversed = (v: any): any => (Array.isArray(v) ? v.map(reversed) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, w]) => [k, reversed(w)])) : v);
    expect(compareCases(reversed(x0), reversed(x0)).fingerprint).toBe(compareCases(x0, x0).fingerprint);
  });
});

describe("a deletion is always found, with its text", () => {
  const cases: [string, string, (x: any) => void][] = [
    ["a person", "Mariam Daoud", (x) => { x.persons.splice(3, 1); }],
    ["an exhibit", "Empty cash drawer", (x) => { x.evidence = x.evidence.filter((e: any) => e.key !== "E-02"); }],
    ["a statement", "I heard a car stop", (x) => { x.statements = x.statements.filter((s: any) => s.person !== "P-04"); }],
    ["a report", "flour footprints", (x) => { x.reports.pop(); }],
    ["a scene", "A long room", (x) => { x.scenes = []; }],
    ["a post", "Good night", (x) => { x.posts = []; }],
    ["a culprit", "Murder of Saeed Qadri", (x) => { x.ground_truth.culprits = []; }],
    ["an eliminated person", "Hatem Saleh", (x) => { x.ground_truth.eliminated = []; }],
    ["a timeline event", "leaves through the back door", (x) => { x.ground_truth.timeline.pop(); }],
    ["a relationship", "Rami Qadri", (x) => { x.ground_truth.relationships = []; }],
    ["a principal evidence", "camera shows his car", (x) => { x.ground_truth.principal_evidence.shift(); }],
    ["a corroborating evidence", "sleep early", (x) => { x.ground_truth.corroborating_evidence.shift(); }],
    ["a red herring", "E-02", (x) => { x.ground_truth.not_connected = []; }],
    ["a clue", "camera shows his car", (x) => { x.clue_candidates.shift(); }],
    ["a container", "BOOK-", (x) => { x.containers = []; }],
    ["a character sheet", "Honest and shy", (x) => { x.characters.pop(); }],
    ["a fact", "struck my father", (x) => { x.characters[0].facts.pop(); }],
    ["the whole solution", "Rami Qadri was in debt", (x) => { x.ground_truth = null; }],
  ];
  it.each(cases)("%s", (_n, text, change) => {
    const c = one(change);
    expect([c.kind, c.approval]).toEqual(["removed", true]);
    expect(`${c.what}\n${c.before}`).toContain(text);
  });
});

describe("a change that matters needs a confirmation", () => {
  it("the culprit: the old one is removed, the new one is added", () => {
    const { changes } = diff((x) => { x.ground_truth.culprits[0].person = "P-03"; });
    expect(changes.map(short)).toEqual([["removed", "ground_truth", true], ["added", "ground_truth", true]]);
    expect([changes[0].before, changes[1].after]).toEqual([expect.stringContaining("Rami Qadri"), expect.stringContaining("Hatem Saleh")]);
  });
  it.each<[string, string, string, (x: any) => void]>([
    ["Part B made visible", "Yes", "No", (x) => { x.evidence.find((e: any) => e.key === "E-05").hidden = false; }],
    ["a statement hidden", "No", "Yes", (x) => { x.statements[0].hidden = true; }],
    ["the victim", "Saeed Qadri (P-01)", "Rami Qadri (P-02)", (x) => { x.case.victim = "P-02"; }],
    ["a role", "witness", "suspect", (x) => { x.persons[3].role = "suspect"; }],
    ["the speaker of a statement", "Mariam Daoud (P-04)", "Hatem Saleh (P-03)", (x) => { x.statements.find((s: any) => s.person === "P-04").person = "P-03"; }],
    ["who can be interviewed", "—", "Yes", (x) => { x.persons[0].interrogable = true; }],
    ["the importance of a clue", "critical", "red_herring", (x) => { x.clue_candidates[0].importance = "red_herring"; }],
    ["a voice", "Charon", "Puck", (x) => { x.characters[0].voice_name = "Puck"; }],
  ])("%s", (_n, before, after, change) => {
    expect(one(change)).toMatchObject({ kind: "changed", approval: true, before, after });
  });
  it("True / Lie, When Confronted and a timeline event show the whole item before and after", () => {
    const lie = one((x) => { x.characters[0].facts[0].truthful = true; });
    expect(lie).toMatchObject({ kind: "changed", approval: true, path: "characters.0.facts.0", before: expect.stringContaining("True / Lie: Lie"), after: expect.stringContaining("True / Lie: True") });
    expect(one((x) => { x.characters[0].facts[3].disclosure = "free"; }).after).toContain("Disclosure: Free");
    expect(one((x) => { x.ground_truth.timeline[1].time = "05:00"; })).toMatchObject({ approval: true, path: "ground_truth.timeline.1" });
    expect(one((x) => { x.ground_truth.timeline.reverse(); })).toMatchObject({ approval: true, what: "Solution: timeline event: order" });
  });
  it("a spelling correction does not; emptying the same box does; a field nobody listed does", () => {
    expect(one((x) => { x.persons[1].occupation = "Bookkeeper"; }).approval).toBe(false);
    expect(one((x) => { x.persons[1].occupation = null; }).approval).toBe(true);
    expect(one((x) => { x.case.title = "The Oven"; }).approval).toBe(false);
    expect(one((x) => { x.evidence[0].description = "Another text"; }).approval).toBe(true);
    expect(one((x) => { x.persons[1].something_new = 1; }).approval).toBe(true);
  });
});

describe("the refused parts of the character sheets", () => {
  const at = (x: any, text: string) => x.characters_rejected.findIndex((r: any) => r.original.includes(text));
  const rejected = (change: (x: any) => void) => diff(change, f0).changes.filter((c) => c.reasons.length && c.kind !== "lost");
  it("emptying the list by hand is found: every item is listed as removed", () => {
    const all = rejected((x) => { x.characters_rejected = []; });
    const n = f0.characters_rejected.length;            // a refused sheet is listed whole, with what is inside it
    expect(all).toHaveLength(n);
    expect(all.every((c) => c.kind === "removed" && c.approval && !!c.before)).toBe(true);
  });
  it("still open: the gate refuses it, so it is no change; removed on purpose: a change", () => {
    expect(rejected(() => {})).toEqual([]);
    expect(rejected((x) => { x.characters_rejected[at(x, "I owe money")].removed = true; })).toMatchObject([{ kind: "removed", before: expect.stringContaining("I owe money") }]);
  });
  it("a text changed inside the list does not hide the original one", () => {
    expect(rejected((x) => { const r = x.characters_rejected[at(x, "I owe money")]; r.original = "nothing"; r.removed = true; })).toMatchObject([{ kind: "removed", before: expect.stringContaining("I owe money") }]);
  });
  it("corrected: shown once, with what it became", () => {
    const { changes } = diff((x) => {
      const [r] = x.characters_rejected.splice(at(x, "I owe money"), 1);
      x.characters[0].facts.push({ ...r.draft, disclosure: "never" });
      const [m] = x.characters_rejected.splice(at(x, "Nervous and quick"), 1);
      x.characters[0].speaking_style = m.value;
    }, f0);
    const fixed = changes.filter((c) => c.kind === "corrected");
    expect(fixed.map((c) => c.after)).toEqual(expect.arrayContaining([expect.stringContaining("Disclosure: Never"), "Speaking style: Nervous and quick to anger."]));
    expect(changes.filter((c) => c.kind === "removed" || c.kind === "added")).toEqual([]);
  });
  it("a refused sheet given to a person: one correction, and its inner items stay open", () => {
    const { changes } = diff((x) => {
      const [h] = x.characters_rejected.splice(at(x, "Character: Hatem Salih"), 1);
      x.characters.push({ person: "P-03", ...h.sheet, source: h.source });
      x.characters_rejected.push(...h.inner.map((n: any) => ({ ...n, person: "P-03" })));
    }, f0);
    expect(changes.filter((c) => c.kind !== "lost").map((c) => [c.kind, c.path])).toEqual([["corrected", "characters.1"]]);
  });
});

describe("ids and fingerprint", () => {
  it("an id belongs to one change and one file; the fingerprint to one exact case", () => {
    const drop = (n: number) => (x: any) => { x.evidence.splice(n, 1); };
    const a = diff(drop(1)), b = diff(drop(2));
    expect(diff(drop(1))).toEqual(a);
    expect(a.changes[0].id).not.toBe(b.changes[0].id);
    const other = { ...structuredClone(x0), unclassified: [{ heading: "Other", text: "file", location: null }] };
    expect(diff(drop(1), other).changes[0].id).not.toBe(a.changes[0].id);
    const minor = diff((x) => { drop(1)(x); x.case.title = "The Oven"; });
    expect(minor.changes.find((c) => c.kind === "removed")!.id).toBe(a.changes[0].id);
    expect(minor.fingerprint).not.toBe(a.fingerprint);
    // changed again, to something else: another change
    const lie = (t: string) => one((x) => { x.characters[0].facts[0].disclosure = t; }).id;
    expect(lie("never")).not.toBe(lie("on_confront"));
  });
  it("two identical items are two changes", () => {
    const twice: any = structuredClone(x0);
    twice.observations = [1, 2].map(() => ({ logged_at: null, location: null, description: "same", source: null, related_evidence: null, hidden: false }));
    const { changes } = diff((x) => { x.observations = []; }, twice);
    expect(new Set(changes.map((c) => c.id)).size).toBe(2);
  });
});
