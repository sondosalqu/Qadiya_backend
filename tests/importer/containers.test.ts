import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { extractCase } from "../../src/importer/extract.js";
import { importReadyExtractionSchema, type Extraction } from "../../src/importer/schema.js";
import { buildContainers, guessKind } from "../../src/importer/parse/containers.js";

/* Containers (agreed with the game side): an exhibit other exhibits are "Found In" is opened by the
   player in its own viewer. Its clue code tells the game which viewer: DEV- / DOC- / BOOK- / CCTV-. */

const problems = (x: unknown) => {
  const r = importReadyExtractionSchema.safeParse(x);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};
const clone = (x: Extraction): Extraction => JSON.parse(JSON.stringify(x));
const ev = (key: string, title: string, found_in: string | null = null, media_type = "image") => ({
  key, title, media_type, description: null, collected_at: null, collected_location: null, found_in,
  description_parts: [], associated_person: null, expected_file: null, hidden: false, source: "A4", confidence: 1,
}) as any;

describe("containers — the example case of the template", () => {
  let x: Extraction;
  beforeAll(async () => { x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx")); });

  it("reads the Found In column: the diary page is inside the diary", () => {
    expect(x.evidence.find((e) => e.key === "E-07")!.found_in).toBe("E-06");
    expect(x.evidence.filter((e) => e.found_in).map((e) => e.key)).toEqual(["E-07"]);
    expect(x.evidence.find((e) => e.key === "E-01")!.collected_location).toBe("Under the table");   // "—" is not a code
  });
  it("makes the diary a BOOK container", () => {
    expect(x.containers).toEqual([{ key: "BOOK-DIARY-01", evidence: "E-06", kind: "book", subtype: "DIARY", confidence: 0.8 }]);
  });
  it("gives the diary ONE clue: the solution's clue takes the container code, with its importance", () => {
    expect(x.clue_candidates.map((c) => `${c.key}:${c.importance}`)).toContain("BOOK-DIARY-01:supporting");
    expect(x.clue_candidates.some((c) => c.key === "CL-E06")).toBe(false);
  });
  it("is accepted", () => {
    expect(x.issues).toEqual([]);
    expect(problems(x)).toEqual([]);
  });

  describe("the gate refuses a wrong container", () => {
    it("Found In an exhibit that is not a container", () => {
      const y = clone(x); y.evidence.find((e) => e.key === "E-02")!.found_in = "E-01";
      expect(problems(y).some((p) => p.includes("E-01 holds E-02 but is not a container"))).toBe(true);
    });
    it("an exhibit inside itself, or inside an unknown exhibit", () => {
      const y = clone(x); y.evidence.find((e) => e.key === "E-07")!.found_in = "E-07";
      expect(problems(y).some((p) => p.includes("cannot be found in itself"))).toBe(true);
      y.evidence.find((e) => e.key === "E-07")!.found_in = "E-99";
      expect(problems(y).some((p) => p.includes("Unknown evidence key E-99"))).toBe(true);
    });
    it("a type the viewer cannot show (an object inside a diary)", () => {
      const y = clone(x); y.evidence.find((e) => e.key === "E-07")!.media_type = "object";
      expect(problems(y).some((p) => p.includes("a book can only hold image / document"))).toBe(true);
    });
    it("only one level (a container inside a container)", () => {
      const y = clone(x);
      y.evidence.push(ev("E-08", "Old notebook", null, "object"));
      y.containers.push({ key: "BOOK-BOOK-01", evidence: "E-08", kind: "book", subtype: "BOOK", confidence: 1 });
      y.evidence.find((e) => e.key === "E-06")!.found_in = "E-08";
      expect(problems(y).some((p) => p.includes("only one level"))).toBe(true);
    });
    it("an empty container, and a code that does not match the kind", () => {
      const y = clone(x); y.evidence.find((e) => e.key === "E-07")!.found_in = null;
      expect(problems(y).some((p) => p.includes("BOOK-DIARY-01 (E-06) is empty"))).toBe(true);
      const z = clone(x); z.containers[0].kind = "cctv";
      expect(problems(z).some((p) => p.includes("does not match its kind cctv"))).toBe(true);
    });
  });
});

describe("containers — the kind is guessed from the exhibit's own words", () => {
  it.each([
    ["Black laptop of Elena Rostova", "device", "LAPTOP"], ["Notebook computer", "device", "LAPTOP"],
    ["USB flash drive", "device", "USB"], ["Mobile phone of Rami", "device", "PHONE"],
    ["Home CCTV system", "cctv", "CAM"], ["Pocket diary", "book", "DIARY"], ["Shop ledger", "book", "LEDGER"],
    ["Handwritten note", "document", "NOTE"], ["Sealed envelope", "document", "LETTER"],
  ])("%s", (title, kind, subtype) => {
    expect(guessKind({ title: title as string, description: null })).toEqual({ kind, subtype });
  });
  it("a thing that is no container is not guessed", () => {
    expect(guessKind({ title: "Kitchen drawer", description: null })).toBe(null);
  });
  it("numbers containers of the same type, and refuses an unknown holder with a clear error", () => {
    const r = buildContainers([ev("E-01", "USB flash drive", null, "digital"), ev("E-02", "Photo 1", "E-01"),
      ev("E-03", "Red USB stick", null, "digital"), ev("E-04", "Photo 2", "E-03"),
      ev("E-05", "Kitchen drawer", null, "object"), ev("E-06", "Knife", "E-05", "object")]);
    expect(r.containers.map((c) => c.key)).toEqual(["DEV-USB-01", "DEV-USB-02"]);
    expect(r.issues.map((i) => i.code)).toEqual(["CONTAINER_KIND_UNKNOWN"]);
  });
  it("warns that the phone viewer is not built yet", () => {
    const r = buildContainers([ev("E-01", "Phone of Rami", null, "digital"), ev("E-02", "Screenshot", "E-01")]);
    expect(r.containers[0].key).toBe("DEV-PHONE-01");
    expect(r.issues.map((i) => i.code)).toEqual(["CONTAINER_NOT_BUILT"]);
  });
});
