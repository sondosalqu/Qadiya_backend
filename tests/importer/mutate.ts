import JSZip from "jszip";

/* =====================================================================
   MUTATION TOOLKIT — makes "other ways of writing the same case file".
   Each mutation changes HOW the file is written, never WHAT it says,
   so the extraction must stay the same.
   Works on the real .docx (zip + XML), so the whole pipeline is tested.
   ===================================================================== */

export interface DocxParts { document: string; styles: string }
export type Mutation = {
  name: string;
  apply: (p: DocxParts) => DocxParts;
  removes?: string[];          // report keys this mutation deletes on purpose (they must be the ONLY difference)
};

export async function unpack(buf: Buffer): Promise<DocxParts> {
  const zip = await JSZip.loadAsync(buf);
  return { document: await zip.file("word/document.xml")!.async("string"), styles: await zip.file("word/styles.xml")!.async("string") };
}
export async function repack(original: Buffer, p: DocxParts): Promise<Buffer> {
  const zip = await JSZip.loadAsync(original);
  zip.file("word/document.xml", p.document);
  zip.file("word/styles.xml", p.styles);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// ---------- top-level body elements (paragraphs and tables) ----------
function bodyParts(xml: string) {
  const start = xml.indexOf("<w:body>") + "<w:body>".length;
  const end = xml.lastIndexOf("<w:sectPr");
  const body = xml.slice(start, end);
  const items: string[] = [];
  const re = /<(\/?)(w:p|w:tbl)(?=[\s>/])[^>]*?(\/?)>/g;
  let depth = 0, from = 0, m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const closing = m[1] === "/", selfClosing = m[3] === "/";
    if (!closing && !selfClosing) { if (depth === 0) from = m.index; depth++; }
    else if (closing) { depth--; if (depth === 0) items.push(body.slice(from, re.lastIndex)); }
    else if (selfClosing && depth === 0) items.push(m[0]);
  }
  return { head: xml.slice(0, start), items, tail: xml.slice(end) };
}
const textOf = (el: string) => [...el.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim();
const withItems = (xml: string, f: (items: string[]) => string[]) => {
  const { head, items, tail } = bodyParts(xml);
  return head + f(items).join("") + tail;
};
// the range of one document: from its "A4." title to the next level-1 title
function docRange(items: string[], no: string): [number, number] {
  const isTitle = (el: string) => /<w:pStyle w:val="Heading1"\/>/.test(el) || /^(PART [ABC]|[ABC]\d+\.)/.test(textOf(el));
  const s = items.findIndex((el) => textOf(el).startsWith(`${no}. `));
  if (s < 0) return [0, 0];                                    // not there (already removed): change nothing
  let e = s + 1;
  while (e < items.length && !(isTitle(items[e]) && /^(PART|[ABC]\d+\.)/.test(textOf(items[e])))) e++;
  return [s, e];
}

const replaceText = (from: string | RegExp, to: string | ((...m: string[]) => string)): Mutation["apply"] => (p) =>
  ({ ...p, document: p.document.replace(typeof from === "string" ? new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : from, to as any) });
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// replace a text only inside one document (e.g. only in the statements of A6)
const inDocument = (no: string, from: string, to: string): Mutation["apply"] => (p) => ({ ...p, document: withItems(p.document, (items) => {
  const [s, e] = docRange(items, no);
  for (let k = s; k < e; k++) items[k] = items[k].split(from).join(to);
  return items;
}) });

// ---------- the mutations ----------
export const MUTATIONS: Mutation[] = [
  { name: "headings typed as bold text (no Word styles)", apply: (p) => ({ ...p, document: withItems(p.document, (items) =>
      items.map((el) => /<w:pStyle w:val="Heading\d"\/>/.test(el)
        ? el.replace(/<w:pStyle w:val="Heading\d"\/>/, "").replace(/<w:r>/g, "<w:r><w:rPr><w:b/></w:rPr>") : el)) }) },
  { name: "heading styles renamed (another language)", apply: (p) => ({ ...p,
      styles: p.styles.replace(/w:val="Heading (\d)"/g, 'w:val="Überschrift $1"').replace(/w:val="heading (\d)"/g, 'w:val="Überschrift $1"') }) },
  { name: "dates written day/month/year", apply: replaceText(/(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})/g,
      (_m, mo, d, y) => `${d}/${MONTHS.indexOf(mo) + 1}/${y}`) },
  { name: "dates written '14 October 2026'", apply: replaceText(/(October) (\d{1,2}), (\d{4})/g, "$2 $1 $3") },
  { name: "labels in capital letters", apply: (p) => ({ ...p, document: ["Document Type", "Document Ref.", "Exhibit", "Description",
      "Collected", "Location", "Statement Of", "Recorded At", "Interviewing Officer", "Person Ref.", "Case Number", "Priority"]
      .reduce((x, l) => x.replace(new RegExp(`<w:t([^>]*)>${l.replace(".", "\\.")}</w:t>`, "g"), `<w:t$1>${l.toUpperCase()}</w:t>`), p.document) }) },
  { name: "other words for labels and columns", apply: (p) => [
      replaceText(">Exhibit Register and Chain of Custody<", ">Evidence Log and Chain of Custody<"),
      replaceText(">Relation to Victim<", ">Relationship to Victim<"),
      replaceText(">Statement Of<", ">Interviewee<"),
      replaceText(">Interviewing Officer<", ">Recorded By<"),
      replaceText(">Date of Incident<", ">Incident Date<"),
      replaceText(">Place of Incident<", ">Incident Location<"),
    ].reduce((x, f) => f(x), p) },
  { name: "spelling mistakes in names inside statements", apply: (p) => [
      inDocument("A6", ">Omar Khatib<", ">Omer Khatib<"),
      inDocument("A6", ">Karim Abu Ali<", ">Kareem Abu Ali<"),
      inDocument("A6", "Statement of: Omar Khatib", "Statement of: Omer Khatib"),
    ].reduce((x, f) => f(x), p) },
  { name: "extra spaces everywhere", apply: (p) => ({ ...p, document: p.document.replace(/<w:t([^>]*)>([^<]+)<\/w:t>/g,
      (_a, attrs, t) => `<w:t xml:space="preserve">  ${t.replace(/ /g, "  ")} </w:t>`) }) },
  { name: "optional documents removed (attendance log, action log)", removes: ["CSU-2026-1187-L", "NDP-CID-2026-0417-AL"], apply: (p) => ({ ...p, document: withItems(p.document, (items) => {
      for (const no of ["A13", "A4"]) { const [s, e] = docRange(items, no); if (s >= 0) items.splice(s, e - s); }
      return items;
    }) }) },
  { name: "documents in another order", apply: (p) => ({ ...p, document: withItems(p.document, (items) => {
      const [s11, e11] = docRange(items, "A11"); const lab = items.splice(s11, e11 - s11);
      const [, e12] = docRange(items, "A12"); items.splice(e12, 0, ...lab);
      return items;
    }) }) },
];

// a small random generator with a seed, so a failing combination can be replayed
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
export function randomCombination(seed: number, size: number): Mutation[] {
  const r = rng(seed);
  const pool = [...MUTATIONS].filter((m) => !m.name.startsWith("dates written '"));   // the two date styles exclude each other
  const pick: Mutation[] = [];
  while (pick.length < size) { const m = pool.splice(Math.floor(r() * pool.length), 1)[0]; if (m) pick.push(m); else break; }
  return pick;
}
