import { describe, it, expect } from "vitest";
import type { Block } from "../../src/importer/read-docx.js";
import { splitDocument } from "../../src/importer/split.js";

// classification of documents the dictionary does not know by name (found on QD-204)
let i = 0;
const H = (level: number, text: string): Block => ({ kind: "heading", index: i++, level, text });
const P = (text: string): Block => ({ kind: "paragraph", index: i++, text, style: null, list: false, bold: false });
const T = (rows: string[][]): Block => ({ kind: "table", index: i++, rows });
const kindOf = (title: string, type?: string) => {
  i = 0;
  const r = splitDocument([P("COVER"), H(1, `A1. ${title}`), ...(type ? [T([["Field", "Details"], ["Document Type", type]])] : []), P("Some text.")]);
  return { kind: r.documents[0].kind, codes: r.issues.map((x) => x.code) };
};

describe("documents with no known name", () => {
  it("a security report / guard log is known", () => {
    expect(kindOf("Guard Log and Building Operations", "Security Report").kind).toBe("security_report");
    expect(kindOf("Alarm Log of the Gallery").kind).toBe("security_report");
  });
  it("a document that calls itself a report or a log is kept as a general report, with a warning (not a blocker)", () => {
    const r = kindOf("Maintenance Log of the Lift");
    expect(r.kind).toBe("general_report");
    expect(r.codes).toContain("GENERIC_REPORT");
    expect(r.codes).not.toContain("UNCLASSIFIED_DOCUMENT");
  });
  it("a document that says nothing about itself is still sent to the admin", () => {
    const r = kindOf("The Blue Notebook");
    expect(r.kind).toBe("unknown");
    expect(r.codes).toContain("UNCLASSIFIED_DOCUMENT");
  });
});
