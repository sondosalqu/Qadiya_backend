/* =====================================================================
   Exhibit codes and person references, written in any of the usual ways
   → one normal form.

     E-13  E13  E 13  e-013  Exhibit 13  Exhibit No. 13  Exh. 13   → "E-13"
     13   (only inside an "Exhibit" column)                          → "E-13"
     P-01  P1  P 1  p-001                                            → "P-01"
   ===================================================================== */

// "E" must be a capital letter (so that words are never read as codes); "exhibit" in any case
const EXHIBIT_SRC = String.raw`\b(?:E\s?-?\s?|(?:[Ee]xhibit|EXHIBIT)s?\s+(?:[Nn]o\.?\s*)?#?\s?|[Ee]xh\.\s*)(\d{1,3})\b`;

const pad = (n: string) => String(Number(n)).padStart(2, "0");

// every exhibit code mentioned in a text, in order, without repeats
export function codesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(EXHIBIT_SRC, "g"))) {
    const code = `E-${pad(m[1])}`;
    if (!out.includes(code)) out.push(code);
  }
  // "Exhibits 4 and 5" → the second number has no word in front of it
  for (const m of text.matchAll(/\b(?:[Ee]xhibits|EXHIBITS)\s+(\d{1,3})((?:\s*(?:,|and|&)\s*\d{1,3})+)/g))
    for (const n of m[2].match(/\d{1,3}/g) ?? []) if (!out.includes(`E-${pad(n)}`)) out.push(`E-${pad(n)}`);
  return out;
}

// the code a text STARTS with, or null
export function leadingCode(text: string): string | null {
  const m = new RegExp("^\\s*" + EXHIBIT_SRC, "i").exec(text);
  return m ? `E-${pad(m[1])}` : null;
}

// the first code in a text; in an "Exhibit" column a bare number is a code too
export function normCode(text: string, bareNumberIsCode = false): string | null {
  if (bareNumberIsCode) {
    const bare = /^\s*#?(\d{1,3})\s*$/.exec(text);
    if (bare) return `E-${pad(bare[1])}`;
  }
  // in a code column / title, "e 7" is a code too: the capital letter is only needed in free text
  const m = new RegExp(EXHIBIT_SRC, "i").exec(text);
  return m ? `E-${pad(m[1])}` : null;
}

// "E-24 — Call Records" → "Call Records"
export const stripLeadingCode = (text: string) =>
  text.replace(new RegExp("^\\s*" + EXHIBIT_SRC, "i"), "").replace(/^\s*[—–:.-]\s*/, "").trim();

// "P1", "P 1", "p-001" → "P-01"; anything else → null
export function normPersonRef(text: string | null): string | null {
  const m = /^\s*P\s?-?\s?(\d{1,3})\s*$/i.exec(text ?? "");
  return m ? `P-${pad(m[1])}` : null;
}
