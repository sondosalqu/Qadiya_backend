import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { compareCases } from "../../src/importer/changes.js";
import { actionOf, ISSUE_POLICY, liveProblems } from "../../src/importer/issue-policy.js";
import { MISTAKES, withMistakes } from "./faulty-case.js";

describe("the policy", () => {
  it("names every code the reader can produce", () => {
    const files = ["split.ts", "extract.ts", ...readdirSync("src/importer/parse").map((f) => `parse/${f}`)];
    const codes = new Set<string>();
    for (const f of files) {
      const src = readFileSync(`src/importer/${f}`, "utf8");
      for (const m of src.matchAll(/code: "([A-Z_]{4,})"/g)) codes.add(m[1]);
      for (const m of src.matchAll(/\b(?:err|warn|lost)\("([A-Z_]{4,})"/g)) codes.add(m[1]);
    }
    // the character sheets keep their own list (characters_rejected), which never was an issue
    const sheets = new Set([...readFileSync("src/importer/parse/characters.ts", "utf8").matchAll(/"([A-Z_]{4,})"/g)].map((m) => m[1]));
    sheets.delete("CHARACTER_TEXT_IGNORED");
    expect([...codes].filter((c) => !sheets.has(c) && !Object.hasOwn(ISSUE_POLICY, c))).toEqual([]);
    expect(codes.size).toBeGreaterThan(45);
  });

  it("an error nobody classified blocks the save, and a warning is not made stronger than it is", () => {
    expect(actionOf({ level: "error", code: "SOMETHING_NEW" })).toBe("block");
    expect(actionOf({ level: "error", code: "toString" })).toBe("block");
    expect(actionOf({ level: "error", code: "BAD_DATE" })).toBe("block");              // known only as information
    expect(actionOf({ level: "warning", code: "SOMETHING_NEW" })).toBe("note");
    expect(actionOf({ level: "warning", code: "PLACEHOLDER_LEFT" })).toBe("note");
    expect(actionOf({ level: "warning", code: "UNKNOWN_ELIMINATED" })).toBe("exclude");  // a loss is a loss, whatever its level
  });
});

describe("every mistake of a Word file", () => {
  it.each(MISTAKES)("$code → $action", async ({ code, action, swaps, drop, lost }) => {
    const x = await extractCase(await withMistakes(swaps, drop));
    const issue = x.issues.find((i) => i.code === code)!;
    expect(issue, JSON.stringify(x.issues.map((i) => i.code))).toBeDefined();
    expect(actionOf(issue)).toBe(action);
    expect(issue.message).not.toBe("");
    const { changes } = compareCases(x, x);
    if (action === "exclude") {
      expect(issue.original).toContain(lost);
      expect(issue.location).toBeTruthy();
      expect(changes).toContainEqual(expect.objectContaining({ kind: "lost", approval: true, before: expect.stringContaining(lost!), reasons: expect.arrayContaining([{ code, message: issue.message }]) }));
    }
    if (action === "fix") expect(liveProblems(x)).toContainEqual(expect.objectContaining({ level: "error", code }));
  });

  it("a one-letter name is an error of the file at its place, not a crash", async () => {
    const x = await extractCase(await withMistakes([["Post by: Rami Qadri", "Post by: X"]]));
    expect(x.issues.find((i) => i.code === "NAME_TOO_SHORT")).toMatchObject({ level: "error", message: expect.stringContaining('"X"'), location: "A6 > Post by: X", original: "Post by: X" });
    expect(x.persons).toHaveLength(4);
    const statement = await extractCase(await withMistakes([["Statement of: Mariam Daoud", "Statement of: M"]]));
    expect(statement.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["NAME_TOO_SHORT", "UNKNOWN_STATEMENT_PERSON"]));
    const register = await extractCase(await withMistakes([["Mariam Daoud", "M"]]));
    expect(register.issues).toContainEqual(expect.objectContaining({ code: "NAME_TOO_SHORT", original: expect.stringContaining("Neighbour, shop owner") }));
  });

  it("other values that used to crash the reader", async () => {
    const verb = await extractCase(await withMistakes([["Rami Qadri killed Saeed Qadri (E-01).", "Rami Qadri fled."]]));
    expect(verb.issues.map((i) => i.code)).toContain("UNREADABLE_RELATIONSHIP");
    const seq = await extractCase(await withMistakes([["2", "1.5", "5. Reconstruction of Events"]]));
    expect(seq.ground_truth!.timeline.map((t) => t.seq)).toEqual([1, 2, 3]);
  });
});
