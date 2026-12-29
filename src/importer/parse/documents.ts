import type { Block } from "../read-docx.js";
import { STATEMENT_TITLE, type DocKind, type DocSection, type SplitIssue, type SplitResult } from "../split.js";
import { readFields, headerFields, withoutHeader, field, findTable, cellOf, writtenOf } from "../util/fields.js";
import { parseDate, dayOf, type DateContext } from "../util/dates.js";
import type { NameResolver } from "../util/names.js";
import { docRef } from "./persons.js";

/* =====================================================================
   PARSER — statements, reports, police observations, social media posts
   and the documents nobody could classify.
   Part C is never read here (it is the solution).
   ===================================================================== */

export interface StatementOut {
  key: string; ref: string | null; person: string;
  type: "witness" | "suspect_initial" | "other";
  title: string | null; format: "narrative" | "qa"; text: string;
  recorded_at: string | null; source: string | null; hidden: boolean; confidence: number;
}
export interface ReportOut {
  key: string; report_type: string; title: string; author: string | null;
  report_date: string | null; content: string; hidden: boolean;
}
export interface ObservationOut {
  logged_at: string | null; location: string | null; description: string;
  source: string | null; related_evidence: string | null; hidden: boolean;
}
export interface PostOut {
  key: string; author: string; platform: string | null; posted_at: string | null; location: string | null;
  caption: string | null; expected_image_file: string | null; image_description: string | null;
  tagged: string[]; hidden: boolean; source: string;
}
export interface UnclassifiedOut { heading: string | null; text: string; location: string | null }

export interface DocumentsResult {
  statements: StatementOut[];
  reports: ReportOut[];
  observations: ObservationOut[];
  posts: PostOut[];
  unclassified: UnclassifiedOut[];
  issues: SplitIssue[];
}

// documents that become a readable police report in the Case File
const REPORT_KINDS: DocKind[] = ["incident_report", "scene_report", "attendance_log", "autopsy", "digital_report",
  "cctv_report", "lab_report", "action_log", "vehicle_report", "records", "search_report", "security_report", "general_report"];

const blockText = (b: Block) => (b.kind === "table" ? b.rows.map((r) => r.join(" | ")).join("\n") : b.text);
const isPhoto = (b: Block) => b.kind === "paragraph" && /^\[photo(graph)?\]/i.test(b.text);
const isHeaderTable = (b: Block) => b.kind === "table" && b.rows.some((r) => /^document\s*(type|ref)/i.test(r[0] ?? ""));
const unquote = (s: string) => s.replace(/^["“]\s*/, "").replace(/\s*["”]$/, "");
const CODE = /\bE-\d{2,3}\b/;

const RIGHTS = /^the interviewee was informed|^the person was informed|right to remain silent/i;
const DECLARATION = /^i,\s.+\bdeclare\b/i;
const SIGNED = /^(signed|witnessed|approved)\s*:/i;

function contextOf(blocks: Block[], ctx: DateContext): DateContext {
  const f = headerFields(blocks);
  const p = parseDate(field(f, "Date / Time", "Date", "Report Date", "Examination", "Recorded At"), ctx);
  return p ? { ...ctx, date: dayOf(p.iso) } : ctx;
}

export function parseDocuments(split: SplitResult, resolver: NameResolver, base: DateContext): DocumentsResult {
  const issues: SplitIssue[] = [];
  const docs = split.documents.filter((d) => d.part !== "C");
  const loc = (d: DocSection, s?: string) => (s ? `${d.no ?? d.title} > ${s}` : d.no ?? d.title);

  // ---------------- statements ----------------
  const statements: StatementOut[] = [];
  const usedKeys = new Set<string>();
  const nextKey = () => { let n = 1; while (usedKeys.has(`S${String(n).padStart(2, "0")}`)) n++; return `S${String(n).padStart(2, "0")}`; };

  const units: { d: DocSection; title: string; blocks: Block[] }[] = [];
  for (const d of docs) {
    if (d.kind === "statement") units.push({ d, title: d.title, blocks: [...d.head, ...d.subsections.flatMap((s) => [
      { kind: "paragraph", index: s.titleIndex, text: s.title, style: null, list: false, bold: true } as Block, ...s.blocks])] });
    if (d.kind === "statements") for (const s of d.subsections) units.push({ d, title: s.title, blocks: s.blocks });
  }
  for (const u of units) {
    const f = headerFields(u.blocks);
    const ref = field(f, "Document Ref.", "Document Reference", "Statement Ref.");
    const name = field(f, "Statement Of", "Name", "Interviewee", "Witness Name")
      ?? STATEMENT_TITLE.exec(u.title)?.[1]?.trim() ?? null;
    const who = name ? resolver.resolve(name) : null;
    if (!who?.key) {
      issues.push({ level: "error", code: "UNKNOWN_STATEMENT_PERSON",
        message: `The statement "${u.title}" belongs to "${name ?? "?"}", who is not a known person.`, location: loc(u.d, u.title), original: [u.title, writtenOf(u.blocks)].join("\n") });
      continue;
    }
    const refKey = ref ? /-?(S\d{2,})$/i.exec(ref)?.[1]?.toUpperCase() ?? null : null;
    const key = refKey && !usedKeys.has(refKey) ? refKey : nextKey();
    usedKeys.add(key);

    const headerLines = new Set([...f.entries()].map(([, v]) => v));
    const body = u.blocks.filter((b) => b.kind === "paragraph" && !RIGHTS.test(b.text) && !DECLARATION.test(b.text) && !SIGNED.test(b.text)
        && !(/^[A-Za-z][A-Za-z .'/()-]{0,40}:\s/.test(b.text) && headerLines.has(b.text.replace(/^[^:]+:\s*/, "").trim())))
      .map((b) => (b as { text: string }).text);
    const qaLines = body.filter((t) => /^[QA]\s*[:.]/.test(t));
    // an interview: at least two questions, or questions and answers only (one short interview is still an interview)
    const questions = qaLines.filter((t) => /^Q/.test(t)).length;
    const spoken = body.filter((t) => !/^(?:statement|interview|testimony|deposition)\s+(?:of|with|by)\s*:/i.test(t));
    const format = questions >= 2 || (questions >= 1 && qaLines.length === spoken.length) ? "qa" : "narrative";
    const text = (format === "qa" ? qaLines : spoken.map(unquote)).join("\n").trim();
    if (!text) {
      issues.push({ level: "warning", code: "EMPTY_STATEMENT", message: `The statement "${u.title}" has no text.`, location: loc(u.d, u.title), original: [u.title, writtenOf(u.blocks)].join("\n") });
      continue;
    }

    const status = (field(f, "Status", "Role") ?? "").toLowerCase();
    const followUp = /revised|supplementary|follow-?up|second|additional/i.test(u.title);
    const type = /witness/.test(status) ? "witness" : /suspect|person of interest|accused/.test(status) && !followUp ? "suspect_initial" : "other";

    statements.push({
      key, ref, person: who.key, type, title: u.title, format, text,
      recorded_at: parseDate(field(f, "Recorded At", "Date", "Date / Time"), base)?.iso ?? null,
      source: field(f, "Interviewing Officer", "Recorded By", "Officer", "Source"),
      hidden: u.d.part === "B", confidence: who.confidence,
    });
  }

  // ---------------- reports ----------------
  const reports: ReportOut[] = docs.filter((d) => REPORT_KINDS.includes(d.kind)).map((d) => {
    const head = headerFields(d.head);
    const content = [
      ...withoutHeader(d.head).filter((b) => !isHeaderTable(b)).map(blockText),
      ...d.subsections.flatMap((s) => [s.title, ...s.blocks.map(blockText)]),
    ].join("\n").trim();
    return {
      key: docRef(d), report_type: d.kind, title: d.title,
      author: field(head, "Prepared By", "Author", "Officer", "Examiner", "Examined By", "Reported By", "Log Kept By", "Officer in Charge"),
      report_date: parseDate(field(head, "Date / Time", "Report Date", "Date", "Examination"), base)?.iso ?? null,
      content: content || d.title, hidden: d.part === "B",
    };
  });

  // ---------------- police observations ----------------
  const observations: ObservationOut[] = [];
  for (const d of docs.filter((x) => x.kind === "observations_log")) {
    const ctx = contextOf(d.head, base);
    const t = findTable([...d.head, ...d.subsections.flatMap((s) => s.blocks)].filter((b) => !isHeaderTable(b)), {
      at: { words: ["Logged At", "Time", "Date / Time", "Logged"] },
      location: { words: ["Location", "Place", "Where"] },
      text: { words: ["Observation", "Observations", "Description", "Note", "Notes"], required: true },
      officer: { words: ["Officer", "By", "Logged By", "Source"] },
    });
    if (!t) { issues.push({ level: "warning", code: "NO_OBSERVATIONS_TABLE", message: "The observations log has no table.", location: loc(d),
      original: writtenOf([...d.head, ...d.subsections.flatMap((s) => s.blocks)]) || d.title }); continue; }
    for (const row of t.rows) {
      const description = cellOf(row, t.col.text);
      if (!description) continue;
      observations.push({
        logged_at: parseDate(cellOf(row, t.col.at), ctx)?.iso ?? null, location: cellOf(row, t.col.location),
        description, source: cellOf(row, t.col.officer), related_evidence: CODE.exec(description)?.[0] ?? null,
        hidden: d.part === "B",
      });
    }
  }

  // ---------------- social media posts ----------------
  const posts: PostOut[] = [];
  for (const d of docs.filter((x) => x.kind === "social_review")) {
    for (const s of d.subsections) {
      const m = /^post by\s*:?\s*(.+)$/i.exec(s.title);
      if (!m) {
        if (s.blocks.length) issues.push({ level: "error", code: "POST_NOT_READ", location: loc(d, s.title), original: [s.title, writtenOf(s.blocks)].join("\n"),
          message: `"${s.title}" is not read: the title of a post is "Post by: Full Name".` });
        continue;
      }
      const who = resolver.resolve(m[1].trim());
      if (!who.key) {
        issues.push({ level: "error", code: "UNKNOWN_POST_AUTHOR", message: `The author of "${s.title}" is not a known person.`, location: loc(d, s.title), original: [s.title, writtenOf(s.blocks)].join("\n") });
        continue;
      }
      const f = readFields(s.blocks);
      const photo = s.blocks.find(isPhoto) as { text: string } | undefined;
      const pm = photo && /^\[photo(?:graph)?\]\s*(?:([\w.-]+\.(?:jpe?g|png|webp))\s*[—–-]\s*)?(.+)$/i.exec(photo.text);
      const tagged: string[] = [];
      for (const part of (field(f, "Tagged", "Tags", "Tagged People") ?? "").split(/,|\band\b/)) {
        const name = part.trim();
        if (!name) continue;
        const r = resolver.resolve(name);
        if (r.key && r.confidence >= 0.8) { if (!tagged.includes(r.key)) tagged.push(r.key); }
        else if (/^[A-Z][a-z]+(\s[A-Z][a-z'-]+)+$/.test(name))
          issues.push({ level: "warning", code: "UNRESOLVED_TAG", message: `"${name}" is tagged but is not a known person.`, location: loc(d, s.title), original: name });
      }
      posts.push({
        key: `POST-${String(posts.length + 1).padStart(2, "0")}`, author: who.key,
        platform: field(f, "Platform", "Network", "Site"),
        posted_at: parseDate(field(f, "Posted At", "Date", "Time", "Posted"), base)?.iso ?? null,
        location: field(f, "Location", "Place", "Check-in"),
        caption: (() => { const c = field(f, "Caption", "Text", "Post"); return c ? unquote(c) : null; })(),
        expected_image_file: pm?.[1]?.toLowerCase() ?? null, image_description: pm?.[2]?.trim() ?? null,
        tagged, hidden: d.part === "B", source: docRef(d),
      });
    }
  }

  // ---------------- documents nobody could classify ----------------
  const unclassified: UnclassifiedOut[] = split.documents.filter((d) => d.kind === "unknown" && d.part !== "C").map((d) => ({
    heading: d.title,
    text: [...d.head.map(blockText), ...d.subsections.flatMap((s) => [s.title, ...s.blocks.map(blockText)])].join("\n"),
    location: d.no ?? d.title,
  }));

  return { statements, reports, observations, posts, unclassified, issues };
}
