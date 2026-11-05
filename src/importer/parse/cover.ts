import type { Block } from "../read-docx.js";
import type { SplitIssue } from "../split.js";
import { readFields, field } from "../util/fields.js";
import { parseDate, type ParsedDate } from "../util/dates.js";

/* =====================================================================
   PARSER — the cover page  →  the "case" object
   Reads the label/value pairs of the cover (table or "Label: value" lines),
   with synonyms for every label. The victim is returned as written; the
   persons parser turns it into a person key.
   ===================================================================== */

export interface CoverResult {
  case_number: string | null;
  title: string | null;
  case_type: string | null;
  priority: "low" | "medium" | "high" | "critical";
  incident: ParsedDate | null;
  incident_location: string | null;
  victim_text: string | null;        // "Rami Haddad, 52, Gallery Director"
  official_status: string | null;
  file_reference: string | null;
  opened: ParsedDate | null;         // when the police file was opened (default day for police logs)
  year: number | null;               // gives a year to dates such as "15/10 03:50"
  issues: SplitIssue[];
}

const PRIORITY: Record<string, CoverResult["priority"]> = {
  critical: "critical", urgent: "critical", "very high": "critical",
  high: "high", medium: "medium", normal: "medium", standard: "medium", moderate: "medium", low: "low",
};

export function parseCover(cover: Block[]): CoverResult {
  const issues: SplitIssue[] = [];
  const f = readFields(cover);
  const warn = (code: string, message: string) => issues.push({ level: "warning", code, message, location: "Cover" });

  const case_number = field(f, "Case Number", "Case No", "Case No.", "Case ID", "Case Reference");
  if (!case_number) issues.push({ level: "error", code: "MISSING_CASE_NUMBER", message: "The cover has no Case Number.", location: "Cover" });

  // title: an explicit field, else a line in quotes, else the line after "CASE FILE"
  let title = field(f, "Case Title", "Title", "Case Name");
  if (!title) {
    const lines = cover.filter((b) => b.kind !== "table").map((b) => (b as { text: string }).text);
    const quoted = lines.find((l) => /^["“'].+["”']$/.test(l));
    // "CASE FILE: “THE SILENT SHADOWS”" — a quoted title on the same line as "Case File"
    const inline = lines.map((l) => /^case file\s*[:—–-]\s*["“](.+?)["”]\s*$/i.exec(l)?.[1]).find(Boolean);
    const k = lines.findIndex((l) => /^case file$/i.test(l));
    const afterCaseFile = k >= 0 ? lines[k + 1] : undefined;          // only when a "CASE FILE" line exists
    title = (quoted ?? inline ?? afterCaseFile ?? null)?.replace(/^["“']|["”']$/g, "").trim() || null;
  }
  // a title typed in capitals is shown in title case: "THE SILENT SHADOWS OF ARCHIVE #404" → "The Silent Shadows of Archive #404"
  if (title && /[A-Z]/.test(title) && title === title.toUpperCase()) title = titleCase(title);
  if (!title) issues.push({ level: "error", code: "MISSING_TITLE", message: "The cover has no case title.", location: "Cover" });

  const rawPriority = field(f, "Priority", "Priority Level", "Urgency");
  let priority: CoverResult["priority"] = "medium";
  if (rawPriority) {
    const p = PRIORITY[rawPriority.toLowerCase().replace(/\s*priority\s*/, "").trim()];
    if (p) priority = p;
    else warn("UNKNOWN_PRIORITY", `Priority "${rawPriority}" was not recognised; "medium" was used.`);
  } else warn("MISSING_PRIORITY", `The cover has no Priority; "medium" was used.`);

  const rawDate = field(f, "Date of Incident", "Incident Date", "Date of Offence", "Date / Time of Incident", "Date");
  const incident = parseDate(rawDate);
  if (rawDate && !incident) warn("BAD_DATE", `The incident date "${rawDate}" could not be read.`);
  const opened = parseDate(field(f, "File Opened", "Date Opened"));
  const year = Number((incident ?? opened)?.iso.slice(0, 4)) || null;

  return {
    case_number,
    title,
    case_type: field(f, "Case Type", "Type of Case", "Crime Type", "Offence"),
    priority,
    incident,
    incident_location: field(f, "Place of Incident", "Incident Location", "Location", "Scene", "Address"),
    victim_text: field(f, "Victim", "Deceased", "Victim Name"),
    official_status: field(f, "Current Status", "Status", "Case Status"),
    file_reference: field(f, "File Reference", "File Ref", "File Ref.", "File No"),
    opened,
    year,
    issues,
  };
}

const SMALL = new Set(["a", "an", "the", "and", "or", "of", "in", "on", "at", "to", "for", "by", "with"]);
export function titleCase(s: string): string {
  return s.toLowerCase().split(/(\s+)/).map((w, i) => (i > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join("");
}
