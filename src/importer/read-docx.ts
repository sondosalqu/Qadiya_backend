import JSZip from "jszip";
import sax from "sax";

/* =====================================================================
   STEP 1 — READER
   Turns a .docx file into an ordered list of blocks:
     heading   (level 1..6)  ← Word heading styles, or any style with an outline level
     paragraph               ← normal text and bullet / numbered items (+ bold flag)
     table     (rows × cols) ← Word tables; merged cells are expanded so every
                                row has one value per grid column
   No interpretation happens here: the reader only says WHAT is in the file.
   The splitter decides what it MEANS (including headings written as plain
   bold text, using the `bold` flag and text patterns).
   ===================================================================== */

export type Block =
  | { kind: "heading"; index: number; level: number; text: string }
  | { kind: "paragraph"; index: number; text: string; style: string | null; list: boolean; bold: boolean }
  | { kind: "table"; index: number; rows: string[][] };

// a block before it gets its index (Omit applied to each kind of the union)
type BlockInput = Block extends infer B ? (B extends Block ? Omit<B, "index"> : never) : never;

export interface ReadResult {
  blocks: Block[];
  warnings: string[];
}

// ---------- safety limits ----------
export interface ReadLimits {
  maxFileBytes: number;      // size of the uploaded .docx
  maxEntries: number;        // files inside the zip
  maxXmlBytes: number;       // uncompressed size (bytes) of document.xml / styles.xml
}
export const DEFAULT_LIMITS: ReadLimits = {
  maxFileBytes: 15 * 1024 * 1024,
  maxEntries: 2000,
  maxXmlBytes: 30 * 1024 * 1024,
};

export class DocxReadError extends Error {
  constructor(public readonly code: "FILE_TOO_LARGE" | "NOT_A_DOCX" | "XML_TOO_LARGE" | "UNSAFE_XML" | "DAMAGED_XML",
              message: string) {
    super(message);
  }
}

// ---------- text cleanup ----------
export function cleanText(s: string): string {
  return s
    .replace(/ /g, " ")            // non-breaking space
    .replace(/[ \t]+/g, " ")            // many spaces / tabs → one space
    .replace(/ *\n */g, "\n")           // no spaces around line breaks
    .trim();
}

// reads one zip entry as text, but stops as soon as it grows past the limit
// (a small .docx can unzip to gigabytes: "zip bomb")
function readEntryLimited(zip: JSZip, name: string, maxBytes: number): Promise<string | null> {
  const file = zip.file(name);
  if (!file) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let done = false;
    const stream = file.nodeStream("nodebuffer");
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        stream.pause();
        reject(new DocxReadError("XML_TOO_LARGE", `${name} is larger than the allowed limit`));
        return;
      }
      parts.push(chunk);
    });
    stream.on("error", (e: Error) => { if (!done) { done = true; reject(new DocxReadError("NOT_A_DOCX", e.message)); } });
    stream.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(parts).toString("utf8")); } });
  });
}

// Word never needs a DTD; refusing it blocks entity tricks ("billion laughs", XXE)
function assertSafeXml(xml: string, name: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new DocxReadError("UNSAFE_XML", `${name} contains a DTD, which is not allowed`);
}

// ---------- styles.xml: style id → { name, heading level } ----------
interface StyleInfo { name: string; basedOn: string | null; outline: number | null }

function parseStyles(xml: string): Map<string, StyleInfo> {
  const styles = new Map<string, StyleInfo>();
  const parser = sax.parser(true, {});
  let current: { id: string; info: StyleInfo } | null = null;

  parser.onopentag = (node) => {
    const a = node.attributes as Record<string, string>;
    if (node.name === "w:style" && a["w:type"] === "paragraph") {
      current = { id: a["w:styleId"], info: { name: a["w:styleId"], basedOn: null, outline: null } };
    } else if (current) {
      if (node.name === "w:name") current.info.name = a["w:val"];
      if (node.name === "w:basedOn") current.info.basedOn = a["w:val"];
      if (node.name === "w:outlineLvl") current.info.outline = Number(a["w:val"]);
    }
  };
  parser.onclosetag = (name) => {
    if (name === "w:style" && current) {
      styles.set(current.id, current.info);
      current = null;
    }
  };
  parser.onerror = (err) => { throw new DocxReadError("DAMAGED_XML", `styles.xml is damaged: ${err.message}`); };
  parser.write(xml).close();
  return styles;
}

// "Heading 2" → 2, "Title" → 1, outline level 1 → 2, otherwise follow "basedOn"
function headingLevel(styleId: string | null, styles: Map<string, StyleInfo>): number | null {
  let id = styleId;
  for (let guard = 0; id && guard < 10; guard++) {
    const st = styles.get(id);
    if (!st) return null;
    const m = /^heading\s*(\d)$/i.exec(st.name.trim());
    if (m) return Number(m[1]);
    if (/^title$/i.test(st.name.trim())) return 1;
    if (st.outline !== null && st.outline < 9) return st.outline + 1;
    id = st.basedOn;
  }
  return null;
}

// ---------- document.xml ----------
interface ParaState {
  style: string | null; list: boolean; outline: number | null; text: string;
  boldChars: number; plainChars: number;     // to decide if the whole paragraph is bold
  breaks: { bold: number; plain: number }[]; // counts at every line break (Shift+Enter), to split the paragraph
}
interface CellState { lines: string[]; span: number; vMerge: "restart" | "continue" | null }
interface TableState { rows: string[][]; row: string[] | null; cell: CellState | null }

const isOn = (v: string | undefined) => v === undefined || !["0", "false", "off"].includes(v);

export async function readDocx(data: Buffer | Uint8Array, limits: Partial<ReadLimits> = {}): Promise<ReadResult> {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  if (data.byteLength > lim.maxFileBytes)
    throw new DocxReadError("FILE_TOO_LARGE", `The file is larger than ${Math.round(lim.maxFileBytes / 1024 / 1024)} MB`);

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new DocxReadError("NOT_A_DOCX", "The file is not a valid .docx (zip) file");
  }
  if (Object.keys(zip.files).length > lim.maxEntries)
    throw new DocxReadError("NOT_A_DOCX", "The file contains too many internal parts");

  const documentXml = await readEntryLimited(zip, "word/document.xml", lim.maxXmlBytes);
  if (!documentXml) throw new DocxReadError("NOT_A_DOCX", "Not a Word document: word/document.xml is missing");
  const stylesXml = await readEntryLimited(zip, "word/styles.xml", lim.maxXmlBytes);
  assertSafeXml(documentXml, "document.xml");
  if (stylesXml) assertSafeXml(stylesXml, "styles.xml");

  const styles = stylesXml ? parseStyles(stylesXml) : new Map<string, StyleInfo>();
  const warnings: string[] = [];
  if (!stylesXml)
    warnings.push("The document has no styles: the reader cannot mark headings; the splitter will rely on text patterns.");

  const blocks: Block[] = [];
  const paras: ParaState[] = [];         // stack: text boxes can hold paragraphs inside a paragraph
  const tables: TableState[] = [];       // stack: tables can be nested
  let inText = false;                    // inside <w:t>
  let runBold = false;                   // current run (<w:r>) is bold
  let inRunProps = false;                // inside <w:rPr> of a run

  const emit = (b: BlockInput) => blocks.push({ ...b, index: blocks.length } as Block);

  const parser = sax.parser(true, {});

  parser.onopentag = (node) => {
    const a = node.attributes as Record<string, string>;
    const p = paras[paras.length - 1];
    const t = tables[tables.length - 1];
    switch (node.name) {
      case "w:p":
        paras.push({ style: null, list: false, outline: null, text: "", boldChars: 0, plainChars: 0, breaks: [] });
        break;
      case "w:pStyle": if (p) p.style = a["w:val"]; break;
      case "w:numPr": if (p) p.list = true; break;
      case "w:outlineLvl": if (p) p.outline = Number(a["w:val"]); break;
      case "w:r": runBold = false; break;
      case "w:rPr": inRunProps = true; break;
      case "w:b": if (inRunProps) runBold = isOn(a["w:val"]); break;
      case "w:t": inText = true; break;
      case "w:tab": if (p) p.text += " "; break;
      case "w:br":
        if (a["w:type"] === "page" || a["w:type"] === "column") break;   // a page break is not a new line of text
        if (p) { p.text += "\n"; p.breaks.push({ bold: p.boldChars, plain: p.plainChars }); }
        break;
      case "w:cr": if (p) { p.text += "\n"; p.breaks.push({ bold: p.boldChars, plain: p.plainChars }); } break;
      case "w:tbl": tables.push({ rows: [], row: null, cell: null }); break;
      case "w:tr": if (t) t.row = []; break;
      case "w:tc": if (t) t.cell = { lines: [], span: 1, vMerge: null }; break;
      case "w:gridSpan": if (t?.cell) t.cell.span = Math.max(1, Number(a["w:val"]) || 1); break;
      case "w:vMerge": if (t?.cell) t.cell.vMerge = a["w:val"] === "restart" ? "restart" : "continue"; break;
    }
  };

  parser.ontext = (txt) => {
    const p = paras[paras.length - 1];
    if (!inText || !p) return;
    p.text += txt;
    const visible = txt.replace(/\s/g, "").length;
    if (runBold) p.boldChars += visible; else p.plainChars += visible;
  };

  parser.onclosetag = (name) => {
    switch (name) {
      case "w:t": inText = false; break;
      case "w:rPr": inRunProps = false; break;

      case "w:p": {
        const p = paras.pop()!;
        const text = cleanText(p.text);
        const table = tables[tables.length - 1];
        if (paras.length) {                       // paragraph inside a text box → part of the outer paragraph
          paras[paras.length - 1].text += text ? " " + text : "";
        } else if (table?.cell) {                 // paragraph inside a table cell
          if (text) table.cell.lines.push(text);
        } else if (text) {
          const level = headingLevel(p.style, styles) ?? (p.outline !== null && p.outline < 9 ? p.outline + 1 : null);
          if (level) emit({ kind: "heading", level, text: text.replace(/\n+/g, " ") });
          else {
            // Shift+Enter makes one Word paragraph look like several: "Post by: X ⏎ Platform: ... ⏎ Caption: ..."
            // Each line becomes its own paragraph, bold or not by itself (so a bold title line is still a title).
            const raw = p.text.split("\n");
            const marks = [{ bold: 0, plain: 0 }, ...p.breaks, { bold: p.boldChars, plain: p.plainChars }];
            raw.forEach((line, k) => {
              const t = cleanText(line);
              if (!t) return;
              const bold = marks[k + 1].bold - marks[k].bold, plain = marks[k + 1].plain - marks[k].plain;
              emit({
                kind: "paragraph", text: t,
                style: p.style ? styles.get(p.style)?.name ?? p.style : null,
                list: p.list,
                bold: bold > 0 && plain === 0,
              });
            });
          }
        }
        break;
      }

      case "w:tc": {
        const t = tables[tables.length - 1];
        if (t?.row && t.cell) {
          const col = t.row.length;                                // grid column where this cell starts
          let text = t.cell.lines.join("\n");
          if (t.cell.vMerge === "continue") {                      // vertical merge: repeat the value above
            text = t.rows[t.rows.length - 1]?.[col] ?? "";
          }
          t.row.push(text);
          for (let i = 1; i < t.cell.span; i++) t.row.push("");   // horizontal merge: keep the columns aligned
        }
        if (t) t.cell = null;
        break;
      }

      case "w:tr": {
        const t = tables[tables.length - 1];
        if (t?.row) t.rows.push(t.row);
        if (t) t.row = null;
        break;
      }

      case "w:tbl": {
        const t = tables.pop()!;
        const outer = tables[tables.length - 1];
        if (outer?.cell) {                        // nested table → flatten into the outer cell
          outer.cell.lines.push(t.rows.map((r) => r.join(" | ")).join("\n"));
          warnings.push("A nested table was flattened into its parent cell.");
        } else if (t.rows.length) {
          emit({ kind: "table", rows: t.rows });
        }
        break;
      }
    }
  };

  parser.onerror = (err) => {
    throw new DocxReadError("DAMAGED_XML", `The Word file is damaged: ${err.message}`);
  };

  parser.write(documentXml).close();
  return { blocks, warnings };
}
