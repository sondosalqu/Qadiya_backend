import type { Block } from "./read-docx.js";

/* =====================================================================
   STEP 2 — SPLITTER
   Blocks  →  cover + documents (A1, A6, B4, C ...) + subsections.

   1. finds boundaries:   PART markers ("PART B — ...", or "SUPPLEMENTARY
                          MATERIAL" for Part B only) and numbered
                          documents ("A3. ...", "B4. ..."), written as
                          - a Word heading, or
                          - a short line fully in bold, or
                          - (file without any heading) a short line that
                            matches the pattern
   2. cuts each document into subsections at its inner headings
      ("Statement of: X", "Post by: X", "1. Summary of Findings" ...)
   3. classifies each document:
        a) the "Document Type" field of its header table   → confidence 1.0
        b) keywords in its title                            → confidence 0.8
        c) its content ("Statement of:", "Post by:" ...)    → confidence 0.6
        d) nothing matched                                  → "unknown" + warning
   It never throws away text: unknown documents are kept and reported.
   ===================================================================== */

export type DocKind =
  | "file_index" | "incident_report" | "persons_register" | "scene_report" | "attendance_log"
  | "exhibit_register" | "statements" | "statement" | "autopsy" | "digital_report" | "cctv_report"
  | "social_review" | "lab_report" | "observations_log" | "action_log" | "vehicle_report"
  | "records" | "search_report" | "security_report" | "general_report" | "final_report" | "unknown";

export type Part = "A" | "B" | "C";

export interface SubSection {
  title: string;                 // the inner heading ("Statement of: Omar Khatib")
  titleIndex: number;            // index of that heading block
  level: number;
  blocks: Block[];
}

export interface DocSection {
  no: string | null;             // "A3", "B4", "C1" — null when the file has no number for it
  title: string;
  part: Part;
  kind: DocKind;
  kindSource: "document_type" | "title" | "content" | "none";
  confidence: number;
  needsReview: boolean;          // true unless the file stated its type: the admin confirms it
  documentType: string | null;   // value of the "Document Type" field, if any
  head: Block[];                 // blocks before the first subsection (header table, intro)
  subsections: SubSection[];
  firstBlock: number;
  lastBlock: number;
}

export interface SplitIssue {
  level: "error" | "warning";
  code: string;
  message: string;
  location: string | null;
  original?: string;             // what was written, when it is not in the extraction (see issue-policy.ts)
}

// a PART marker that only divides the file ("PART B — SUPPLEMENTARY DOCUMENTS")
export interface Divider {
  part: Part;
  title: string;
  index: number;
  blocks: Block[];               // text written under the marker, before the first document
  subsections: SubSection[];
}

/* "8. Character Sheets" of Part C. It is taken OUT of the documents before anything is classified, so no
   other parser (ground truth, evidence, people …) ever reads it: a title such as "Relationships" or a
   fact about E-03 inside a sheet cannot mix with the solution or with what players see. */
export interface CharacterSheetsSection {
  location: string;              // "C1 > 8. Character Sheets"
  intro: Block[];                // written under the title, before the first "Character: Full Name"
  sheets: SubSection[];          // every inner title below it (normally "Character: Full Name")
}

export interface SplitResult {
  cover: Block[];
  documents: DocSection[];
  dividers: Divider[];
  characterSheets: CharacterSheetsSection[];
  misplacedSheets: CharacterSheetsSection[];   // written in Part A or B, which players read: refused, never parsed
  issues: SplitIssue[];
}

// ---------- patterns ----------
const PART_RE = /^PART\s+([ABC])\b\s*(?:[—–:-]\s*(.*))?$/i;
// Part B written without the words "PART B" ("SUPPLEMENTARY MATERIAL", "Additional Documents").
// There is NO such synonym for Part C: the solution must always be marked clearly.
const PART_B_WORDS = /^(?:supplementary|additional|further|subsequent)\s+(?:material|materials|documents?|evidence|investigation|enquiries|inquiries|file)\b[^.]*$/i;

// the title of one statement: "Statement of: X", "Interview with X", "Second Interview with: X", "Testimony of X"
// (a note in brackets after the name is not part of it: "Statement of: Rami Qadri (second interview)")
export const STATEMENT_TITLE = /\b(?:statement|interview|testimony|deposition)\s+(?:of|with|by)\s*:?\s*(.+?)(?:\s*\([^)]*\))?\s*$/i;
const SHEETS_TITLE = /^(?:[ABC]?\s?\d{1,2}\s*[.)]?\s*)?(?:[—–:-]\s*)?character\s+sheets?\b/i;
export const CHARACTER_TITLE = /^character\s*[:—–-]\s*(.*)$/i;       // "Character: Rami Qadri"
const DOC_RE = /^([ABC])\s?(\d{1,2})[.)]\s+(.+)$/i;
const MAX_BOUNDARY_LEN = 140;                 // a boundary is a title, not a paragraph
const QA_RE = /^[QA]\s*[:.]/;                  // interview lines are never titles

// keyword dictionary: order = priority when two kinds have the same score
const KIND_KEYWORDS: [DocKind, string[]][] = [
  ["final_report", ["final investigation report", "case closure", "closing report", "charge sheet", "final report"]],
  ["file_index", ["file index", "table of contents", "contents of the file", "index"]],
  ["exhibit_register", ["exhibit register", "evidence register", "exhibit log", "evidence log", "chain of custody", "exhibit list", "evidence list", "list of exhibits", "list of evidence", "property register"]],
  ["attendance_log", ["attendance log", "scene log", "entry log", "scene attendance"]],
  ["persons_register", ["persons involved", "persons register", "people involved", "list of persons", "persons of interest", "persons register"]],
  ["scene_report", ["crime scene examination", "scene examination", "crime scene report", "scene report"]],
  ["incident_report", ["incident report", "initial report", "occurrence report", "first report"]],
  ["autopsy", ["autopsy", "post-mortem", "post mortem", "patholog"]],
  ["vehicle_report", ["vehicle examination", "vehicle search", "vehicle report", "car examination"]],
  ["digital_report", ["digital evidence", "digital forensics", "forensic extraction", "phone extraction"]],
  ["cctv_report", ["cctv", "camera footage", "video review", "footage review"]],
  ["social_review", ["social media", "open source", "osint", "online posts"]],
  ["lab_report", ["laboratory", "lab report", "lab results", "forensic lab"]],
  ["observations_log", ["observations log", "observation log", "police observations", "observations"]],
  ["action_log", ["action log", "investigation log", "case notes", "actions taken log"]],
  ["security_report", ["security report", "security log", "guard log", "guard report", "alarm log", "sensor log", "building log", "patrol log", "security operations"]],
  ["search_report", ["search report", "search of", "house search", "search warrant", "premises search", "search"]],
  ["records", ["records analysis", "financial records", "phone records", "bank records", "call records", "records"]],
  ["statements", ["statements", "interviews", "testimonies"]],
  ["statement", ["statement", "interview", "testimony", "deposition"]],
];

const norm = (s: string) => s.toLowerCase().replace(/[—–]/g, "-").replace(/\s+/g, " ").trim();

// ("notes", "memo" are too vague: "Weather Notes" could be anything, so it stays for the admin)
const GENERIC_REPORT = /\b(report|log|logbook|record|records|analysis|examination|register)\b/i;

// whole words only: "records" must not match "recorded"
const hasPhrase = (text: string, phrase: string) =>
  new RegExp(`(^|[^a-z])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(text);

// returns the kind and how specific the match was (a phrase is safer than one word)
function kindFromText(text: string): { kind: DocKind; phrase: boolean } | null {
  const t = norm(text);
  let best: { kind: DocKind; phrase: boolean } | null = null;
  let bestScore = 0;
  for (const [kind, words] of KIND_KEYWORDS) {
    // longest matching keyword wins: "crime scene examination" beats "examination"
    for (const w of words) {
      if (hasPhrase(t, w) && w.length > bestScore) { best = { kind, phrase: w.includes(" ") }; bestScore = w.length; }
    }
  }
  return best;
}

// value of a "Document Type" row in a two-column header table
function documentTypeOf(blocks: Block[]): string | null {
  for (const b of blocks) {
    if (b.kind !== "table") continue;
    const row = b.rows.find((r) => r.length >= 2 && /^document\s*type$/i.test(r[0].trim()));
    if (row) return row[1].trim() || null;
  }
  return null;
}

// sections a real Final Investigation Report must contain (with accepted synonyms)
export const FINAL_REPORT_SECTIONS: { name: string; required: boolean; words: string[] }[] = [
  { name: "Summary of Findings", required: true, words: ["summary of findings", "summary", "findings"] },
  { name: "Persons Charged", required: true, words: ["persons charged", "accused", "charges", "charged"] },
  { name: "Reconstruction of Events", required: true, words: ["reconstruction of events", "sequence of events", "reconstruction", "timeline"] },
  { name: "Evidence Supporting the Charges", required: true, words: ["evidence supporting", "supporting evidence", "evidence against", "principal evidence", "key evidence", "main evidence", "evidence of guilt", "incriminating evidence"] },
  { name: "Persons Eliminated", required: false, words: ["persons eliminated", "eliminated", "cleared"] },
  { name: "Evidence Not Connected to the Crime", required: false, words: ["not connected", "unrelated evidence", "irrelevant evidence"] },
  { name: "Established Relationships", required: false, words: ["established relationships", "relationships"] },
];

export function missingFinalReportSections(d: DocSection): string[] {
  const titles = d.subsections.map((s) => norm(s.title));
  return FINAL_REPORT_SECTIONS.filter((sec) => sec.required)
    .filter((sec) => !titles.some((t) => sec.words.some((w) => hasPhrase(t, w))))
    .map((sec) => sec.name);
}

function kindFromContent(subsections: SubSection[]): DocKind | null {
  const titles = subsections.map((s) => s.title ?? "");
  const has = (...words: string[]) => titles.some((t) => words.some((w) => hasPhrase(norm(t), w)));
  if (has("persons charged", "accused") && has("reconstruction of events", "sequence of events", "reconstruction"))
    return "final_report";
  if (titles.filter((t) => STATEMENT_TITLE.test(t)).length >= 2) return "statements";
  if (titles.some((t) => STATEMENT_TITLE.test(t))) return "statement";
  if (titles.filter((t) => /^post by\s*:/i.test(t)).length >= 1) return "social_review";
  return null;
}

// ---------- boundary detection ----------
interface Boundary { type: "part" | "doc" | "sub"; level: number; text: string; part?: Part; no?: string; title?: string; synonym?: boolean }

function boundaryOf(b: Block, anyHeading: boolean, insideIndex: boolean): Boundary | null {
  if (b.kind === "table") return null;
  const text = b.text;
  const isHeading = b.kind === "heading";
  const looksLikeTitle = isHeading || (b.kind === "paragraph" && (b.bold || !anyHeading) && text.length <= MAX_BOUNDARY_LEN && !text.includes("\n"));
  if (!looksLikeTitle) return null;

  // a PART marker is a top-level title: a level-1 heading, or a bold line in a file without headings.
  // Inside the File Index, "Part B — Supplementary Documents" is only a sub-title of the index.
  const part = PART_RE.exec(text);
  const topLevel = isHeading ? b.level === 1 : !anyHeading;
  if (part && topLevel && !insideIndex) return { type: "part", level: isHeading ? b.level : 1, text, part: part[1].toUpperCase() as Part, title: part[2]?.trim() || undefined };
  if (PART_B_WORDS.test(text.trim()) && topLevel && !insideIndex) return { type: "part", level: isHeading ? b.level : 1, text, part: "B", title: text.trim(), synonym: true };

  const doc = DOC_RE.exec(text);
  if (doc) {
    const p = doc[1].toUpperCase() as Part;
    return { type: "doc", level: isHeading ? b.level : 1, text, part: p, no: `${p}${Number(doc[2])}`, title: doc[3].trim() };
  }
  // an un-numbered level-1 heading such as "File Index" is a document too
  if (isHeading && b.level === 1) return { type: "doc", level: 1, text, title: text };
  // ... and so is an index written as a bold line in a file without headings
  if (!isHeading && /^(file index|index|table of contents|contents)$/i.test(text.trim())) return { type: "doc", level: 1, text, title: text };
  // inner titles: Word headings; bold lines only count when the file has no headings at all
  // (in a styled file a bold line is emphasis, e.g. a bold "Q: ..." question or a warning stamp)
  if (isHeading) return { type: "sub", level: b.level, text };
  if (!anyHeading && b.kind === "paragraph" && b.bold && !QA_RE.test(text)) return { type: "sub", level: 2, text };
  // ... or, in such a file, a plain line that can only be a title: "Post by: X", "Statement of: X"
  if (!anyHeading && b.kind === "paragraph" && /^(?:post by|statement of|interview with|testimony of)\s*:\s*\S/i.test(text)) return { type: "sub", level: 2, text };
  return null;
}

// ---------- the character sheets ----------
type OpenDoc = DocSection & { fromPartMarker: boolean };
function takeCharacterSheets(docs: OpenDoc[]): { docs: OpenDoc[]; sections: CharacterSheetsSection[]; misplaced: CharacterSheetsSection[] } {
  const sections: CharacterSheetsSection[] = [];
  const misplaced: CharacterSheetsSection[] = [];
  const kept: OpenDoc[] = [];
  // Part A and B are read by players: the sheets are refused there (parseCharacters reports them), and are in no document
  const take = (d: OpenDoc, s: CharacterSheetsSection) => { (d.part === "C" ? sections : misplaced).push(s); };
  for (const d of docs) {
    if (/\b(index|contents)\b/i.test(d.title)) { kept.push(d); continue; }      // only listed there
    if (SHEETS_TITLE.test(d.title)) {                                            // written as a document of its own
      take(d, { location: `${d.no ?? d.part} > ${d.title}`, intro: d.head, sheets: d.subsections });
      continue;
    }
    const rest: SubSection[] = [];
    let open: { level: number; s: CharacterSheetsSection } | null = null;
    for (const sub of d.subsections) {
      if (SHEETS_TITLE.test(sub.title.trim())) {
        open = { level: sub.level, s: { location: `${d.no ?? d.part} > ${sub.title}`, intro: sub.blocks, sheets: [] } };
        take(d, open.s);
      } else if (open && (sub.level > open.level || CHARACTER_TITLE.test(sub.title.trim()))) {
        open.s.sheets.push(sub);                 // (a file without headings has one level only: the title decides)
      } else {
        open = null;
        rest.push(sub);
      }
    }
    d.subsections = rest;
    kept.push(d);
  }
  return { docs: kept, sections, misplaced };
}

// ---------- main ----------
export function splitDocument(blocks: Block[]): SplitResult {
  const issues: SplitIssue[] = [];
  const anyHeading = blocks.some((b) => b.kind === "heading");
  if (!anyHeading) issues.push({ level: "warning", code: "NO_HEADINGS",
    message: "The file uses no Word headings; documents were detected from bold or numbered lines.", location: null });

  const cover: Block[] = [];
  const docs: (DocSection & { fromPartMarker: boolean })[] = [];
  let part: Part = "A";
  let current: (DocSection & { fromPartMarker: boolean }) | null = null;
  let currentSub: SubSection | null = null;
  const seenParts = new Set<Part>(["A"]);

  const open = (b: Block, title: string, no: string | null, p: Part, fromPartMarker: boolean) => {
    current = {
      no, title, part: p, kind: "unknown", kindSource: "none", confidence: 0, needsReview: true, documentType: null,
      head: [], subsections: [], firstBlock: b.index, lastBlock: b.index, fromPartMarker,
    };
    currentSub = null;
    docs.push(current);
  };

  // a PART marker is only real if no document of an EARLIER part comes after it
  // ("Part C — Case Closure" listed inside the index, before A1, is not the start of Part C)
  const pre = blocks.map((b) => boundaryOf(b, anyHeading, false));
  const realPart = new Set<number>();
  pre.forEach((bd, k) => {
    if (bd?.type !== "part") return;
    const earlierLater = pre.slice(k + 1).some((o) => o?.type === "doc" && o.part && o.part < bd.part!);
    if (!earlierLater) realPart.add(k);
  });

  for (const [k, b] of blocks.entries()) {
    const insideIndex = !!current && /\b(index|contents)\b/i.test((current as DocSection).title);
    let bd = boundaryOf(b, anyHeading, insideIndex);
    if (bd?.type === "part" && !realPart.has(k)) bd = { type: "sub", level: 2, text: bd.text };
    // "Additional Evidence" inside Part B or C is a section title, not the start of Part B
    if (bd?.type === "part" && bd.synonym && part !== "A") bd = { type: "sub", level: 2, text: bd.text };

    if (bd?.type === "part") {
      part = bd.part!;
      seenParts.add(part);
      open(b, bd.title ?? bd.text, part === "C" ? "C1" : null, part, true);
      continue;
    }
    if (bd?.type === "doc") {
      const p = bd.part ?? part;
      if (bd.part && bd.part !== part)
        issues.push({ level: "warning", code: "PART_MISMATCH",
          message: `"${bd.text}" is numbered ${bd.no} but appears inside Part ${part}; its number was used.`, location: bd.text });
      open(b, bd.title ?? bd.text, bd.no ?? null, p, false);
      continue;
    }

    if (!current) { cover.push(b); continue; }
    const doc = current as DocSection;
    doc.lastBlock = b.index;

    if (bd?.type === "sub") {
      currentSub = { title: bd.text, titleIndex: b.index, level: bd.level, blocks: [] };
      doc.subsections.push(currentSub);
      continue;
    }
    if (currentSub) (currentSub as SubSection).blocks.push(b);
    else doc.head.push(b);
  }

  // a PART marker becomes a document only if no numbered document follows it in that part and
  // something is written under it (PART C — FINAL INVESTIGATION REPORT is a document;
  // PART B — SUPPLEMENTARY DOCUMENTS, followed directly by the next title, is just a divider)
  const { docs: plain, sections: characterSheets, misplaced: misplacedSheets } = takeCharacterSheets(docs);
  const documents: DocSection[] = [];
  const dividers: Divider[] = [];
  for (const d of plain) {
    const hasNumbered = plain.some((o) => o !== d && !o.fromPartMarker && o.part === d.part && o.no);
    const empty = d.head.every((b) => b.kind !== "table" && !b.text.trim()) && !d.subsections.length;   // nothing written under it
    if (d.fromPartMarker && (hasNumbered || empty)) {
      // keep its text: nothing written in the file may disappear
      dividers.push({ part: d.part, title: d.title, index: d.firstBlock, blocks: d.head, subsections: d.subsections });
      continue;
    }
    const { fromPartMarker: _ignored, ...rest } = d;
    documents.push(rest);
  }

  // classification
  for (const d of documents) {
    const all = [...d.head, ...d.subsections.flatMap((s) => s.blocks)];
    d.documentType = documentTypeOf(all.slice(0, 3));
    const byType = d.documentType ? kindFromText(d.documentType) : null;
    const byTitle = kindFromText(d.title);
    const byContent = kindFromContent(d.subsections);

    if (byType) { d.kind = byType.kind; d.kindSource = "document_type"; d.confidence = 1; }
    else if (byTitle) { d.kind = byTitle.kind; d.kindSource = "title"; d.confidence = byTitle.phrase ? 0.8 : 0.6; }
    else if (byContent) { d.kind = byContent; d.kindSource = "content"; d.confidence = 0.6; }
    d.needsReview = d.kindSource !== "document_type";

    // a collection of statements titled "Initial Statements" keeps its kind even if its type field says "Statement"
    if (d.kind === "statement" && byContent === "statements") { d.kind = "statements"; }

    // last chance: the file SAYS it is a report / log / record, only of a kind we have no word for
    // ("Maintenance Log", "Weather Report"). It is kept as a readable police report, and the admin is
    // told to check it — a warning, not a blocker. A document saying nothing about itself stays unknown.
    if (d.kind === "unknown" && GENERIC_REPORT.test(`${d.documentType ?? ""} ${d.title}`)) {
      d.kind = "general_report"; d.kindSource = d.documentType && GENERIC_REPORT.test(d.documentType) ? "document_type" : "title";
      d.confidence = 0.4; d.needsReview = true;
      issues.push({ level: "warning", code: "GENERIC_REPORT",
        message: `"${d.title}" is not a known kind of document; it was kept as a general report. Please check it.`, location: d.no ?? d.title });
    }
    if (d.kind === "unknown")
      issues.push({ level: "warning", code: "UNCLASSIFIED_DOCUMENT",
        message: `Could not tell what "${d.title}" is; it was sent to the admin for review.`, location: d.no ?? d.title });
  }

  // structural checks
  const nos = documents.map((d) => d.no).filter((n): n is string => !!n);
  for (const n of new Set(nos)) if (nos.filter((x) => x === n).length > 1)
    issues.push({ level: "error", code: "DUPLICATE_DOCUMENT_NO",
      message: `Document number ${n} is used more than once; every document needs its own number.`, location: n });

  // the solution must be in Part C, exactly once, and complete
  const finals = documents.filter((d) => d.kind === "final_report");
  for (const f of finals.filter((d) => d.part !== "C"))
    issues.push({ level: "error", code: "FINAL_REPORT_OUTSIDE_PART_C",
      message: `"${f.title}" looks like the case solution but is in Part ${f.part}, which players can read. Move it to Part C.`,
      location: f.no ?? f.title });
  const finalsInC = finals.filter((d) => d.part === "C");
  if (!documents.some((d) => d.part === "C"))
    issues.push({ level: "error", code: "MISSING_PART_C",
      message: "The file has no Part C (Final Investigation Report); the case cannot be imported without its solution.", location: null });
  else if (finalsInC.length === 0)
    issues.push({ level: "error", code: "MISSING_FINAL_REPORT",
      message: "Part C does not contain a recognisable Final Investigation Report.", location: "C" });
  else if (finalsInC.length > 1)
    issues.push({ level: "error", code: "MULTIPLE_FINAL_REPORTS",
      message: "Part C contains more than one Final Investigation Report.", location: "C" });
  for (const f of finalsInC) {
    const missing = missingFinalReportSections(f);
    if (missing.length)
      issues.push({ level: "error", code: "FINAL_REPORT_INCOMPLETE",
        message: `The Final Investigation Report is missing: ${missing.join(", ")}.`, location: f.no ?? f.title });
  }
  if (cover.length === 0)
    issues.push({ level: "warning", code: "NO_COVER", message: "The file has no cover page before the first document.", location: null });

  return { cover, documents, dividers, characterSheets, misplacedSheets, issues };
}
