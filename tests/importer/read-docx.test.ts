import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import JSZip from "jszip";
import {
  Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, LevelFormat, VerticalMergeType,
} from "docx";
import { readDocx, DocxReadError, type Block } from "../../src/importer/read-docx.js";

const FIXTURE = "tests/importer/fixtures/QD-001_Police_Case_File.docx";

const headings = (blocks: Block[], level?: number) =>
  blocks.filter((b): b is Extract<Block, { kind: "heading" }> => b.kind === "heading" && (level === undefined || b.level === level))
        .map((b) => b.text);
const tables = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { kind: "table" }> => b.kind === "table");
const paragraphs = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { kind: "paragraph" }> => b.kind === "paragraph");

// builds a small .docx in memory for edge cases
async function makeDocx(children: (Paragraph | Table)[]) {
  const doc = new Document({
    numbering: { config: [{ reference: "b", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•" }] }] },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}
const cell = (...lines: (string | Table)[]) =>
  new TableCell({ children: lines.map((l) => (typeof l === "string" ? new Paragraph(l) : l)) as (Paragraph | Table)[] });

// a zip that looks like a .docx, with any document.xml we want
async function rawDocx(documentXml: string) {
  const zip = new JSZip();
  zip.file("word/document.xml", documentXml);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// every character of every <w:t>, in file order, without whitespace
async function rawTextOf(docx: Buffer) {
  const xml = await (await JSZip.loadAsync(docx)).file("word/document.xml")!.async("string");
  const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
                                 .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  return [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => decode(m[1])).join("").replace(/\s/g, "");
}
const blocksText = (blocks: Block[]) =>
  blocks.map((b) => (b.kind === "table" ? b.rows.flat().join("") : b.text)).join("").replace(/\s/g, "");

describe("readDocx — QD-001 case file", () => {
  let blocks: Block[] = [];
  let warnings: string[] = [];
  beforeAll(async () => {
    ({ blocks, warnings } = await readDocx(readFileSync(FIXTURE)));
  });

  it("reads without warnings", () => {
    expect(warnings).toEqual([]);
  });

  it("loses, duplicates or reorders no character of the file", async () => {
    expect(blocksText(blocks)).toBe(await rawTextOf(readFileSync(FIXTURE)));
  });

  it("finds the three parts and the main documents as level-1 headings", () => {
    const h1 = headings(blocks, 1);
    expect(h1).toContain("A1. Initial Incident Report");
    expect(h1).toContain("A6. Initial Statements");
    expect(h1).toContain("PART B — SUPPLEMENTARY DOCUMENTS");
    expect(h1).toContain("PART C — FINAL INVESTIGATION REPORT");
  });

  it("keeps statements as level-2 headings", () => {
    expect(headings(blocks, 2)).toContain("Statement of: Omar Khatib");
  });

  it("reads key tables completely, header included", () => {
    const exhibits = tables(blocks).find((t) => t.rows[0][0] === "Exhibit" && t.rows.some((r) => r[0] === "E-13"))!;
    expect(exhibits.rows[0]).toEqual(["Exhibit", "Description", "Type", "Collected", "Location"]);
    expect(exhibits.rows.map((r) => r[0])).toEqual(
      ["Exhibit", "E-01", "E-02", "E-03", "E-04", "E-05", "E-06", "E-07", "E-08", "E-09", "E-10", "E-11", "E-12", "E-13"]);
    expect(exhibits.rows.find((r) => r[0] === "E-13")).toEqual(
      ["E-13", "Street CCTV footage, Al-Qaryun Street", "Video", "09:15", "Al-Shifa Pharmacy"]);

    const persons = tables(blocks).find((t) => t.rows[0][0] === "Ref." && t.rows[0][1] === "Name")!;
    expect(persons.rows.map((r) => r[0])).toEqual(["Ref.", "P-01", "P-02", "P-03", "P-04", "P-05", "P-06"]);

    const timeline = tables(blocks).find((t) => t.rows[0][0] === "Seq.")!;
    expect(timeline.rows).toHaveLength(11);
    expect(timeline.rows.every((r) => r.length === 4)).toBe(true);
  });

  it("marks bullet items as list paragraphs", () => {
    const usb = paragraphs(blocks).find((p) => p.text.startsWith("E-14 — The USB files"));
    expect(usb?.list).toBe(true);
  });

  it("keeps Q/A lines as separate paragraphs", () => {
    expect(paragraphs(blocks).some((p) => p.text === "Q: Where were you on the evening of October 14?")).toBe(true);
  });

  it("numbers blocks in reading order and cleans spaces", () => {
    blocks.forEach((b, i) => expect(b.index).toBe(i));
    expect(blocks.some((b) => "text" in b && /\s{2,}|^\s|\s$/.test(b.text.replace(/\n/g, "")))).toBe(false);
  });
});

describe("readDocx — edge cases", () => {
  it("detects headings, bullets, line breaks and nested tables", async () => {
    const inner = new Table({ rows: [new TableRow({ children: [cell("a"), cell("b")] })] });
    const buf = await makeDocx([
      new Paragraph({ text: "My Case", heading: HeadingLevel.TITLE }),
      new Paragraph({ text: "Section", heading: HeadingLevel.HEADING_2 }),
      new Paragraph({ text: "point one", numbering: { reference: "b", level: 0 } }),
      new Paragraph({ children: [new TextRun("line one"), new TextRun({ text: "line two", break: 1 })] }),
      new Paragraph({ children: [new TextRun("too   many  spaces ")] }),
      new Paragraph(""),                                           // empty → ignored
      new Table({ rows: [new TableRow({ children: [cell("x", "y"), cell(inner)] })] }),
    ]);
    const { blocks, warnings } = await readDocx(buf);

    // a line break (Shift+Enter) splits one Word paragraph into two paragraphs
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "heading", "paragraph", "paragraph", "paragraph", "paragraph", "table"]);
    expect(headings(blocks)).toEqual(["My Case", "Section"]);
    expect((blocks[0] as any).level).toBe(1);                      // Title counts as level 1
    expect((blocks[1] as any).level).toBe(2);
    expect((blocks[2] as any).list).toBe(true);
    expect([(blocks[3] as any).text, (blocks[4] as any).text]).toEqual(["line one", "line two"]);
    expect((blocks[5] as any).text).toBe("too many spaces");
    expect((blocks[6] as any).rows).toEqual([["x\ny", "a | b"]]);
    expect(warnings).toContain("A nested table was flattened into its parent cell.");
  });

  it("a line break keeps the bold of each line: a bold title line stays a title", async () => {
    const buf = await makeDocx([new Paragraph({ children: [
      new TextRun({ text: "Principal Evidence", bold: true }), new TextRun({ text: "E-04 — the grease matches.", break: 1 }),
    ] })]);
    const { blocks } = await readDocx(buf);
    expect(blocks.map((b) => [(b as any).text, (b as any).bold])).toEqual([["Principal Evidence", true], ["E-04 — the grease matches.", false]]);
  });

  it("flags paragraphs written fully in bold (headings typed without a style)", async () => {
    const buf = await makeDocx([
      new Paragraph({ children: [new TextRun({ text: "A3. Crime Scene Report", bold: true })] }),
      new Paragraph({ children: [new TextRun({ text: "Status: ", bold: true }), new TextRun("Witness")] }),
    ]);
    const p = paragraphs((await readDocx(buf)).blocks);
    expect(p.map((x) => x.bold)).toEqual([true, false]);
  });

  it("expands merged cells so every row keeps one value per column", async () => {
    const buf = await makeDocx([
      new Table({
        rows: [
          new TableRow({ children: [cell("Time"), cell("Door"), cell("Event")] }),
          new TableRow({ children: [
            new TableCell({ children: [new Paragraph("22:58")], verticalMerge: VerticalMergeType.RESTART }),
            cell("Rear door"), cell("Unlock"),
          ] }),
          new TableRow({ children: [
            new TableCell({ children: [new Paragraph("")], verticalMerge: VerticalMergeType.CONTINUE }),
            cell("Climate panel"), cell("Maintenance mode"),
          ] }),
          new TableRow({ children: [new TableCell({ children: [new Paragraph("Note across two columns")], columnSpan: 2 }), cell("x")] }),
        ],
      }),
    ]);
    const t = tables((await readDocx(buf)).blocks)[0];
    expect(t.rows).toEqual([
      ["Time", "Door", "Event"],
      ["22:58", "Rear door", "Unlock"],
      ["22:58", "Climate panel", "Maintenance mode"],        // vertical merge → value repeated
      ["Note across two columns", "", "x"],                  // horizontal merge → columns stay aligned
    ]);
  });
});

describe("readDocx — safety", () => {
  it("rejects a file that is not a Word document", async () => {
    const zip = new JSZip(); zip.file("hello.txt", "hi");
    await expect(readDocx(await zip.generateAsync({ type: "nodebuffer" }))).rejects.toThrow("word/document.xml is missing");
  });

  it("rejects something that is not even a zip", async () => {
    await expect(readDocx(Buffer.from("hello"))).rejects.toThrow(DocxReadError);
  });

  it("rejects a file above the size limit", async () => {
    await expect(readDocx(readFileSync(FIXTURE), { maxFileBytes: 1000 })).rejects.toThrow("larger than");
  });

  it("stops unzipping when the XML grows past the limit (zip bomb)", async () => {
    const huge = `<w:document><w:body><w:p><w:r><w:t>${"a".repeat(2_000_000)}</w:t></w:r></w:p></w:body></w:document>`;
    const buf = await rawDocx(huge);
    expect(buf.byteLength).toBeLessThan(50_000);              // tiny on disk ...
    await expect(readDocx(buf, { maxXmlBytes: 1_000_000 })).rejects.toThrow("larger than the allowed limit");
  });

  it("refuses XML with a DTD (entity expansion attacks)", async () => {
    const evil = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><w:document><w:body/></w:document>`;
    await expect(readDocx(await rawDocx(evil))).rejects.toThrow("DTD");
  });
});
