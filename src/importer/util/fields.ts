import type { Block } from "../read-docx.js";

/* =====================================================================
   Small helpers to read "Label: value" information, wherever it is:
     - two-column tables   | Document Ref. | CSU-2026-1187 |
     - paragraphs          Age: 34
   and to find a table by the names of its columns (with synonyms).
   ===================================================================== */

export const normLabel = (s: string) =>
  s.toLowerCase().replace(/[.:]+$/g, "").replace(/\s+/g, " ").trim();

const LABEL_LINE = /^([A-Za-z][A-Za-z .'/()-]{0,40}?)\s*:\s+(.+)$/s;

// all "label → value" pairs found in the given blocks (first one wins)
export function readFields(blocks: Block[]): Map<string, string> {
  const out = new Map<string, string>();
  const put = (label: string, value: string) => {
    const k = normLabel(label);
    if (k && value.trim() && !out.has(k)) out.set(k, value.trim());
  };
  for (const b of blocks) {
    if (b.kind === "table") {
      for (const row of b.rows) if (row.length === 2 && row[0].length <= 40) put(row[0], row[1]);
    } else if (b.kind === "paragraph") {
      const m = LABEL_LINE.exec(b.text);
      if (m) put(m[1], m[2]);
    }
  }
  return out;
}

// the details written at the TOP of a document or statement, in any form:
// a header table, and/or "Label: value" lines — stops at the first normal paragraph
function headerBlocks(blocks: Block[], max = 14): Block[] {
  const head: Block[] = [];
  for (const b of blocks.slice(0, max)) {
    if (b.kind === "table" && b.rows.every((r) => r.length === 2)) { head.push(b); continue; }
    if (b.kind === "paragraph" && LABEL_LINE.test(b.text) && b.text.length < 200 && !/^[QA]\s*:/.test(b.text)) { head.push(b); continue; }
    if (head.length) break;                    // details are over (an interview line "Q: ..." is never a detail)
    if (b.kind === "paragraph" && /^\[photo/i.test(b.text)) continue;
    break;
  }
  return head;
}
export function headerFields(blocks: Block[], max = 14): Map<string, string> {
  return readFields(headerBlocks(blocks, max));
}
// the same blocks without their header details (for descriptions and report texts)
export function withoutHeader(blocks: Block[]): Block[] {
  const head = new Set(headerBlocks(blocks));
  return blocks.filter((b) => !head.has(b));
}

// value of the first label that exists, among synonyms
export function field(fields: Map<string, string>, ...labels: string[]): string | null {
  for (const l of labels) {
    const v = fields.get(normLabel(l));
    if (v) return v;
  }
  return null;
}

export interface FoundTable {
  rows: string[][];            // data rows (header removed)
  col: Record<string, number>; // logical column name → index (-1 if absent)
  block: Block;
}

/**
 * Finds the first table whose header row has every REQUIRED column (any synonym).
 * columns = { name: { words: [...synonyms], required?: boolean } }
 */
export function findTable(
  blocks: Block[],
  columns: Record<string, { words: string[]; required?: boolean }>,
): FoundTable | null {
  for (const b of blocks) {
    if (b.kind !== "table" || b.rows.length < 2) continue;
    const header = b.rows[0].map(normLabel);
    const col: Record<string, number> = {};
    let ok = true;
    for (const [name, spec] of Object.entries(columns)) {
      const idx = header.findIndex((h) => spec.words.some((w) => h === normLabel(w)));
      col[name] = idx;
      if (idx < 0 && spec.required) { ok = false; break; }
    }
    if (ok) return { rows: b.rows.slice(1), col, block: b };
  }
  return null;
}

/* Lines written as a list instead of a table:
     "E-01 — Shovel with blood — Object — 07:40 — near the well"
   → ["E-01", "Shovel with blood", "Object", "07:40", "near the well"]
   Fields are separated by a dash WITH spaces around it, so "Al-Masri" stays whole. */
export const SPLIT_FIELDS = /\s+[—–-]\s+/;
export function listRows(blocks: Block[], minFields = 2): { cells: string[]; block: Block }[] {
  const out: { cells: string[]; block: Block }[] = [];
  for (const b of blocks) {
    if (b.kind !== "paragraph" || /^[QA]\s*[:.]/.test(b.text)) continue;
    const cells = b.text.split(SPLIT_FIELDS).map((c) => c.trim()).filter(Boolean);
    if (cells.length >= minFields) out.push({ cells, block: b });
  }
  return out;
}

export const cellOf =(row: string[], idx: number) => (idx >= 0 ? (row[idx] ?? "").trim() || null : null);

// everything written in the blocks, tables row by row: what an issue keeps as `original`
export const writtenOf = (blocks: Block[]) =>
  blocks.map((b) => (b.kind === "table" ? b.rows.map((r) => r.join(" | ")).join("\n") : b.text)).join("\n").trim();

// plain text of paragraphs (not tables), one paragraph per line
export const textOf = (blocks: Block[]) =>
  blocks.filter((b) => b.kind !== "table").map((b) => (b as { text: string }).text).join("\n").trim();
