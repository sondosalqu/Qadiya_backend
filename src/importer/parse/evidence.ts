import type { Block } from "../read-docx.js";
import type { DocSection, SplitIssue, SplitResult } from "../split.js";
import { headerFields, withoutHeader, field, findTable, cellOf, listRows } from "../util/fields.js";
import { normCode, leadingCode, stripLeadingCode, codesIn } from "../util/codes.js";
import { parseDate, dayOf, type DateContext } from "../util/dates.js";
import { docRef } from "./persons.js";

/* =====================================================================
   PARSER — evidence items and crime scenes

   An evidence item is CREATED from:
     1. an exhibit table (Exhibit | Description | Type | Collected | Location),
        or the same written as lines: "E-01 — Shovel — Object — 07:40 — near the well"
     2. a report about one exhibit       ("Exhibit: E-14 — black USB flash drive")
     3. a subsection titled with a code  ("E-24 — Call Records of Karim Abu Ali")
   and ENRICHED (description) from:
     - subsections / reports about an existing code (E-11 door log, E-13 CCTV)
     - transcription lines ("E-17 label: ...")
     - photograph lines   ("[PHOTOGRAPH] E-21.jpg — ...")  → expected file name

   Visibility rules (descriptions are shown to players):
     - Part C is NEVER read here: it holds the solution.
     - Every piece of description keeps its source and part (description_parts).
     - description = Part A text + text from the document that REGISTERED the
       exhibit. Text from any OTHER Part B document is withheld: it is unlocked
       on its own, so players read it in that document once it is opened.
     - description_parts is for the admin review only. Player APIs must never
       return it (see SECURITY RULES in schema.ts).
   expected_file is the name the admin is expected to upload; it does not mean
   the file exists. The media step links real uploads by this name.
   ===================================================================== */

export type MediaType = "image" | "video" | "object" | "digital" | "document";

export interface EvidenceOut {
  key: string;
  title: string;
  media_type: MediaType;
  description: string | null;
  collected_at: string | null;
  collected_location: string | null;
  found_in: string | null;              // the exhibit it is stored in ("Found In" column): files in a laptop, pages of a diary
  description_parts: { text: string; source: string; hidden: boolean }[];   // every piece, with where it came from
  associated_person: string | null;     // never guessed by the algorithm ("only if proven")
  expected_file: string | null;         // name to upload, e.g. "E-13.mp4" — NOT a stored file
  hidden: boolean;
  source: string;
  confidence: number;
}

export interface SceneOut {
  key: string;
  title: string;
  description: string | null;
  expected_image_file: string | null;   // name to upload, e.g. "scene_main_hall.jpg"
  hidden: boolean;
  source: string;
}

export interface EvidenceResult {
  evidence: EvidenceOut[];
  scenes: SceneOut[];
  issues: SplitIssue[];
}

export { normCode };          // "E13", "E 13", "e-013", "Exhibit 13" → "E-13"  (util/codes.ts)

const TYPE_WORDS: [MediaType, RegExp][] = [
  ["video", /\b(video|cctv|footage|recording|clip|mp4)\b/i],
  ["image", /\b(image|photo|photograph|picture|screenshot|jpg|png)\b/i],
  // plain "records" is paper (bank, sales, medical); electronic records name their source ("call", "phone", "server", "log")
  ["digital", /\b(digital|log|logs|phone|call|usb|data|electronic|server|file|files)\b/i],
  ["document", /\b(document|records?|bank|financial|receipt|report|letter|note|catalog|catalogue|page|book|paper|guestbook|ticket|policy|invoice|transfer|statement of account|agreement|contract|loan|will|deed)\b/i],
  ["object", /\b(object|physical|item|weapon|fibers?|fibres?|powder|glass|glasses|watch|statuette)\b/i],
];
// a field that is ONLY a type word ("Object", "Digital evidence", "Video") — used to recognise list lines
const TYPE_CELL = /^(?:physical\s+)?(object|physical|item|video|cctv|footage|image|photo|photograph|picture|digital|electronic|document|paper)(?:\s+(?:evidence|item|record|file))?$/i;

// the "Type" column, with synonyms
function mediaTypeOf(typeCell: string | null, description: string): { type: MediaType; sure: boolean } {
  if (typeCell) for (const [t, re] of TYPE_WORDS) if (re.test(typeCell)) return { type: t, sure: true };
  for (const [t, re] of TYPE_WORDS) if (re.test(description)) return { type: t, sure: false };
  return { type: "object", sure: false };
}

// the date a document speaks about, to give a day to times like "01:35"
function docContext(d: DocSection, year: number | null): DateContext {
  const f = headerFields(d.head.length ? d.head : d.subsections[0]?.blocks ?? []);
  const raw = field(f, "Date / Time", "Date", "Report Date", "Examination", "Recorded At");
  const p = parseDate(raw, { year: year ?? undefined });
  return { year: year ?? undefined, date: p ? dayOf(p.iso) : undefined };
}

// table rows → readable text lines ("22:58 | Rear loading door | Keypad — MAINTENANCE CODE | Unlock")
const tableText = (b: Block) => (b.kind === "table" ? b.rows.map((r) => r.join(" | ")).join("\n") : "");
const blockText = (b: Block) => (b.kind === "table" ? tableText(b) : b.text);
const isPhoto = (b: Block) => b.kind === "paragraph" && /^\[photo(graph)?\]/i.test(b.text);

export function parseEvidence(split: SplitResult, year: number | null): EvidenceResult {
  const issues: SplitIssue[] = [];
  const evidence = new Map<string, EvidenceOut>();
  const extra = new Map<string, { text: string; source: string; hidden: boolean }[]>();   // enrichment per code
  const docs = split.documents.filter((d) => d.part !== "C");
  const loc = (d: DocSection, s?: string) => (s ? `${d.no ?? d.title} > ${s}` : d.no ?? d.title);

  const create = (e: EvidenceOut, where: string, written: string) => {
    const old = evidence.get(e.key);
    if (old) {
      issues.push({ level: "error", code: "DUPLICATE_EVIDENCE_CODE",
        message: `${e.key} is registered twice ("${old.title}" and "${e.title}"); only the first one is read.`, location: where, original: written });
      return;
    }
    evidence.set(e.key, e);
  };
  const enrich = (code: string, text: string, d: DocSection) => {
    if (!text.trim()) return;
    const list = extra.get(code) ?? [];
    if (!list.some((x) => x.text === text.trim()))
      list.push({ text: text.trim(), source: docRef(d), hidden: d.part === "B" });
    extra.set(code, list);
  };

  // ---------- 1. exhibit tables (any document: register, scene, vehicle ...) ----------
  for (const d of docs) {
    const ctx = docContext(d, year);
    const blocks = [...d.head, ...d.subsections.flatMap((s) => s.blocks)];
    for (const b of blocks) {
      if (b.kind !== "table") continue;
      const t = findTable([b], {
        code: { words: ["Exhibit", "Exhibit No.", "Exhibit No", "Exhibit Ref.", "Item", "Item No.", "Evidence", "Evidence No.", "Code", "Ref."], required: true },
        desc: { words: ["Description", "Item Description", "Details"], required: true },
        type: { words: ["Type", "Media", "Media Type", "Kind", "Category"] },
        collected: { words: ["Collected", "Collected At", "Time Collected", "Date Collected", "Time", "Time Seized", "Seized", "Recovered", "Seized At"] },
        location: { words: ["Location", "Found At", "Collected From", "Place", "Seized From", "Recovered From"] },
        inside: { words: ["Found In", "Inside", "Contained In", "Inside Exhibit", "Stored In", "Part Of"] },
      });
      if (!t) continue;
      for (const row of t.rows) {
        const key = normCode(cellOf(row, t.col.code) ?? "", true);      // in this column "3" means E-03
        const title = cellOf(row, t.col.desc);
        if (!key || !title) {
          // in the register every row is an exhibit; in other documents such a row is part of the report's text
          if (d.kind === "exhibit_register" && row.some((c) => /[\p{L}\p{N}]/u.test(c)))
            issues.push({ level: "error", code: "EXHIBIT_ROW_INCOMPLETE",
              message: `A row of the exhibit register has no ${key ? "description" : "exhibit code"}, so it is not read.`, location: loc(d), original: row.join(" | ") });
          continue;
        }
        const mt = mediaTypeOf(cellOf(row, t.col.type), title);
        const when = parseDate(cellOf(row, t.col.collected), ctx);
        if (!mt.sure)
          issues.push({ level: "warning", code: "GUESSED_MEDIA_TYPE",
            message: `${key}: type not given; "${mt.type}" was guessed from the description.`, location: loc(d) });
        // "Found In": an exhibit code = the thing it is stored in (a laptop, a diary, a CCTV system);
        // any other text is only a place, kept as the location
        const insideCell = cellOf(row, t.col.inside);
        const foundIn = insideCell ? normCode(insideCell, true) : null;
        create({
          key, title, media_type: mt.type, description: null, collected_at: when?.iso ?? null,
          collected_location: cellOf(row, t.col.location) ?? (foundIn ? null : insideCell), found_in: foundIn,
          description_parts: [], associated_person: null, expected_file: null,
          hidden: d.part === "B", source: docRef(d), confidence: mt.sure ? 1 : 0.8,
        }, loc(d), row.join(" | "));
      }
    }
  }

  // ---------- 1b. the same register written as lines ----------
  // A line is an exhibit only if it STARTS with a code AND one of its fields is exactly a type word
  // ("Object", "Video" ...). A sentence that merely begins with a code is never taken as an exhibit.
  for (const d of docs) {
    const ctx = docContext(d, year);
    for (const { cells } of listRows([...d.head, ...d.subsections.flatMap((s) => s.blocks)], 3)) {
      const key = leadingCode(cells[0]);
      if (!key || stripLeadingCode(cells[0])) continue;                 // the first field must be the code alone
      const typeIdx = cells.findIndex((c, i) => i > 0 && TYPE_CELL.test(c));
      if (typeIdx < 0) continue;
      const others = cells.slice(1).filter((_, i) => i + 1 !== typeIdx);
      const timeIdx = others.findIndex((c) => !!parseDate(c, ctx) || /^\d{1,2}[:.]\d{2}\b/.test(c));
      const when = timeIdx >= 0 ? parseDate(others[timeIdx], ctx) : null;
      const rest = others.filter((_, i) => i !== timeIdx);
      const title = rest[0];
      if (!title) continue;
      create({
        key, title, media_type: mediaTypeOf(cells[typeIdx], title).type, description: null, collected_at: when?.iso ?? null,
        collected_location: rest.slice(1).join(", ") || null, found_in: null, description_parts: [], associated_person: null, expected_file: null,
        hidden: d.part === "B", source: docRef(d), confidence: 0.9,
      }, loc(d), cells.join(" — "));
    }
  }

  // ---------- 2 + 3. reports about one exhibit, and subsections titled with a code ----------
  for (const d of docs) {
    const f = headerFields(d.head);
    const exhibitField = field(f, "Exhibit", "Exhibit No.", "Evidence");
    const codesInField = exhibitField ? codesIn(exhibitField) : [];
    if (exhibitField && codesInField.length === 1) {
      const key = codesInField[0];
      const body = [...withoutHeader(d.head), ...d.subsections.flatMap((s) => [s.title, ...s.blocks])]
        .filter((x) => typeof x === "string" || !isPhoto(x))
        .map((x) => (typeof x === "string" ? x : blockText(x))).filter((x) => !/^signed:/i.test(x)).join("\n");
      if (!evidence.has(key)) {
        const title = stripLeadingCode(exhibitField) || d.title;
        const mt = mediaTypeOf(null, `${title} ${d.kind}`);
        create({ key, title, media_type: d.kind === "digital_report" ? "digital" : mt.type, description: null,
                 collected_at: null, collected_location: null, found_in: null, description_parts: [], associated_person: null, expected_file: null,
                 hidden: d.part === "B", source: docRef(d), confidence: 0.8 }, loc(d), body);
      }
      enrich(key, body, d);
    }

    for (const s of d.subsections) {
      const key = leadingCode(s.title);
      if (!key) continue;
      const title = stripLeadingCode(s.title);
      if (!evidence.has(key)) {
        // no type column here: the title decides ("Loan agreement" → document); if the title has no type word,
        // the document it is in gives a hint ("Bank Records of ...") and the admin is asked to check
        const own = mediaTypeOf(null, title);
        const fromTitle = TYPE_WORDS.some(([, re]) => re.test(title));
        const mt = fromTitle ? own : mediaTypeOf(null, d.title);
        if (!fromTitle)
          issues.push({ level: "warning", code: "GUESSED_MEDIA_TYPE",
            message: `${key}: neither a type nor a type word in "${title}"; "${mt.type}" was guessed from its document "${d.title}".`, location: loc(d, s.title) });
        create({ key, title, media_type: mt.type, description: null, collected_at: null, collected_location: null, found_in: null,
                 description_parts: [], associated_person: null, expected_file: null, hidden: d.part === "B", source: docRef(d), confidence: 0.8 },
               loc(d, s.title), s.title);
      }
      enrich(key, [title, ...s.blocks.filter((b) => !isPhoto(b)).map(blockText)].join("\n"), d);
    }
  }

  // ---------- transcription lines and photographs ----------
  for (const d of docs) {
    for (const b of [...d.head, ...d.subsections.flatMap((s) => s.blocks)]) {
      if (b.kind !== "paragraph") continue;
      const tr = /^(E\s?-?\s?\d{1,3})\s+([a-z][a-z ]{0,30}):\s*(.+)$/is.exec(b.text);     // "E-17 label: ..."
      if (tr) enrich(normCode(tr[1])!, `${tr[2].trim()}: ${tr[3].trim()}`, d);
      const ph = /^\[photo(?:graph)?\]\s*(E\s?-?\s?\d{1,3})\.(jpe?g|png|webp|mp4|webm)\b/i.exec(b.text);
      if (ph) {
        const e = evidence.get(normCode(ph[1])!);
        if (e) e.expected_file = `${normCode(ph[1])}.${ph[2].toLowerCase()}`;
      }
    }
  }

  // visibility is decided per SOURCE, not per exhibit: a Part B text is shown with the exhibit
  // only if it comes from the very document that registered the exhibit (both unlock together)
  for (const [key, parts] of extra) {
    const e = evidence.get(key);
    if (!e) continue;
    e.description_parts = parts;
    const shown = parts.filter((x) => !x.hidden || x.source === e.source);
    e.description = shown.map((x) => x.text).join("\n\n") || null;
    for (const w of parts.filter((x) => !shown.includes(x)))
      issues.push({ level: "warning", code: "ENRICHMENT_WITHHELD",
        message: `What ${w.source} (Part B) says about ${key} was not added to its description, because ${w.source} is unlocked separately; players will read it there once it is opened.`,
        location: w.source });
  }

  // ---------- codes mentioned in Parts A/B that were never registered ----------
  const mentioned = new Set<string>();
  for (const d of docs) for (const b of [...d.head, ...d.subsections.flatMap((s) => s.blocks)])
    for (const m of blockText(b).matchAll(/\bE-\d{2,3}\b/g)) mentioned.add(m[0]);
  for (const code of mentioned) if (!evidence.has(code))
    issues.push({ level: "warning", code: "UNKNOWN_EVIDENCE_CODE", message: `${code} is mentioned but never registered.`, location: null });

  return { evidence: [...evidence.values()].sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true })),
           scenes: parseScenes(docs), issues };
}

// ---------- crime scenes: one per scene examination report ----------
export function parseScenes(docs: DocSection[]): SceneOut[] {
  const scenes: SceneOut[] = [];
  for (const d of docs.filter((x) => x.kind === "scene_report")) {
    const blocks = [...d.head, ...d.subsections.flatMap((s) => s.blocks)];
    const f = headerFields(d.head);
    const photo = blocks.find((b) => b.kind === "paragraph" && /^\[photo(graph)?\]\s*(scene_[a-z0-9_]+)\.(jpe?g|png|webp)/i.test(b.text));
    const pm = photo && /(scene_([a-z0-9_]+))\.(jpe?g|png|webp)/i.exec((photo as { text: string }).text);
    const sceneField = field(f, "Scene", "Location", "Place");
    const title = sceneField?.split(",")[0].trim() || d.title.split(/[—–-]/).pop()!.trim();
    const key = pm ? pm[2].toLowerCase() : title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const described = d.subsections.find((s) => /description|scene/i.test(s.title) && !/photograph/i.test(s.title));
    const description = (described ? described.blocks : d.head.slice(1))
      .filter((b) => b.kind === "paragraph" && !isPhoto(b)).map((b) => (b as { text: string }).text).join("\n") || null;
    scenes.push({ key, title, description, expected_image_file: pm ? `${pm[1].toLowerCase()}.${pm[3].toLowerCase()}` : null,
                  hidden: d.part === "B", source: docRef(d) });
  }
  return scenes;
}
