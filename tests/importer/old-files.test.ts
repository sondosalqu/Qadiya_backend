import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";

/* Word files written before the Character Sheets (no section 8) read EXACTLY as before.
   before-characters.json holds the hash of each file's whole extraction, taken with the code of commit
   0fd6b3e, before the sheets were added. Three things came later and are taken out first: the text an issue
   keeps (original), the look of a person (none of these files describes one), and the warning about a section of Part C that no reader knows (QD-001 has one). If a later change to the reader is on purpose, take them again. */
const before: Record<string, string> = JSON.parse(readFileSync("tests/importer/before-characters.json", "utf8"));

describe("files without character sheets", () => {
  it.each(Object.entries(before))("%s", async (file, hash) => {
    const { characters, characters_rejected, ...rest } = await extractCase(readFileSync(`tests/importer/${file}`));
    expect([characters, characters_rejected]).toEqual([[], []]);
    const added = rest.issues.filter((i) => i.code === "UNKNOWN_PART_C_SECTION");
    expect(added.map((i) => i.location)).toEqual(file.includes("QD-001") ? ["C1 > 8. Recommendation"] : []);
    rest.issues = rest.issues.filter((i) => !added.includes(i)).map(({ original: _text, ...i }) => i);
    expect(rest.persons.map((p) => p.appearance).filter(Boolean)).toEqual([]);
    rest.persons = rest.persons.map(({ appearance: _look, ...p }) => p) as typeof rest.persons;
    expect(createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 32)).toBe(hash);
  });
});
