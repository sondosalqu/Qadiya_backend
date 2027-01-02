import { readDocx, type ReadLimits } from "./read-docx.js";
import { splitDocument, type DocSection } from "./split.js";
import { parseCover } from "./parse/cover.js";
import { parsePersons, resolveVictim, docRef } from "./parse/persons.js";
import { parseEvidence } from "./parse/evidence.js";
import { buildContainers } from "./parse/containers.js";
import { parseDocuments } from "./parse/documents.js";
import { parseGroundTruth } from "./parse/ground-truth.js";
import { parseCharacters } from "./parse/characters.js";
import { suggest } from "./suggest.js";
import { textRank } from "./util/summarize.js";
import { dayOf } from "./util/dates.js";
import { readFields, findTable, cellOf } from "./util/fields.js";
import { extractionSchema, type Extraction } from "./schema.js";
import { MISSING } from "./issue-policy.js";

/* =====================================================================
   THE ALGORITHM — one call:   .docx  →  extraction (JSON, schema-valid)

     read → split → cover → persons → evidence & scenes → containers → documents
          → ground truth (+ inferred clues) → summaries → suggestions
          → character sheets (secret; split keeps them away from every other parser)
   The result ALWAYS has the same shape. Whether it may be imported is
   decided by importReadyExtractionSchema (errors, unclassified, keys).
   ===================================================================== */

// The version of the reader and of the extraction it makes. A review of an older one cannot be saved (the
// original is signed with it, see import-original.ts): change it with every change to what the reader produces.
export const EXTRACTION_VERSION = "2026-12-29";

function narrativeOf(d: DocSection | undefined): string | null {
  if (!d) return null;
  const sec = d.subsections.find((s) => /detail|narrative|summary|description|incident/i.test(s.title)) ?? null;
  const blocks = sec ? sec.blocks : d.head;
  const text = blocks.filter((b) => b.kind === "paragraph" && !b.list).map((b) => (b as { text: string }).text).join("\n");
  return text.trim() || null;
}

// the template's [placeholders] that were not replaced: "[Full Name]", "[HH:MM]" ...
// ([PHOTOGRAPH] is a real tag). One or two brackets may be part of the story ("[sic]"), so they are
// only a warning; three or more mean the template was not filled in, and the file is refused.
function placeholderIssues(blocks: { kind: string; text?: string; rows?: string[][] }[]) {
  const found: string[] = [];
  for (const b of blocks) {
    const text = b.kind === "table" ? b.rows!.flat().join(" ") : b.text ?? "";
    for (const m of text.matchAll(/\[(?!PHOTOGRAPH\])[^\]\n]{1,80}\]/gi)) if (!found.includes(m[0])) found.push(m[0]);
  }
  if (!found.length) return [];
  const many = found.length >= 3;
  return [{ level: many ? "error" as const : "warning" as const, code: "PLACEHOLDER_LEFT",
    message: `${many ? "The template was not filled in completely" : "Text in square brackets was found"}: ${found.slice(0, 8).join(", ")}${found.length > 8 ? ` and ${found.length - 8} more` : ""}.`,
    location: null }];
}

export async function extractCase(data: Buffer | Uint8Array, limits: Partial<ReadLimits> = {}): Promise<Extraction> {
  const { blocks, warnings } = await readDocx(data, limits);       // throws DocxReadError on unsafe / broken files
  const split = splitDocument(blocks);
  const cover = parseCover(split.cover);
  const people = parsePersons(split);
  const victim = resolveVictim(cover.victim_text, people);
  const year = cover.year;
  const base = { year: year ?? undefined, date: (cover.opened ?? cover.incident) ? dayOf((cover.opened ?? cover.incident)!.iso) : undefined };
  const ev = parseEvidence(split, year);
  const box = buildContainers(ev.evidence);           // laptops, diaries, CCTV systems … (exhibits other exhibits are "Found In")
  const docs = parseDocuments(split, people.resolver, base);
  const gt = parseGroundTruth(split, {
    resolver: people.resolver,
    evidence: new Set(ev.evidence.map((e) => e.key)),
    statements: new Set(docs.statements.map((s) => s.key)),
    statementOwners: docs.statements.map((s) => ({ key: s.key, person: s.person })),
    posts: docs.posts,
  });

  // summaries: only from the incident report of Part A (what players may read)
  const brief = narrativeOf(split.documents.find((d) => d.kind === "incident_report" && d.part === "A"));
  const summaries = {
    initial_brief: brief,
    summary_text: brief ? textRank(brief, 3).join(" ") : null,
    short_description: brief ? textRank(brief, 1).join(" ") : null,
  };

  // the File Index gives the date each document was added
  const index = split.documents.find((d) => d.kind === "file_index");
  const dates = new Map<string, string>();
  for (const b of index ? [...index.head, ...index.subsections.flatMap((s) => s.blocks)] : []) {
    const t = findTable([b], { no: { words: ["No.", "No", "#"], required: true }, date: { words: ["Date Added", "Added", "Date"] } });
    for (const row of t?.rows ?? []) { const no = cellOf(row, t!.col.no); const d = cellOf(row, t!.col.date); if (no && d) dates.set(no, d); }
  }

  // a ground truth that cannot be scored is not a ground truth
  const groundTruth = gt.ground_truth && gt.ground_truth.culprits.length && gt.ground_truth.timeline.length && gt.ground_truth.narrative
    ? gt.ground_truth : null;

  // ONE clue per thing: a clue about a container alone takes the container's code (CL-E05 → DEV-LAPTOP-01),
  // so opening the laptop in the game and the importance in the solution are the same clue
  const renamed = new Map<string, string>();
  const clues = (groundTruth ? gt.clue_candidates : []).map((c) => {
    const only = c.refs.length === 1 && c.refs[0].kind === "evidence" ? box.containers.find((b) => b.evidence === c.refs[0].key) : undefined;
    if (!only) return c;
    renamed.set(c.key, only.key);
    return { ...c, key: only.key };
  });
  const suggestions = suggest(docs.statements, groundTruth, gt.clue_candidates, people.resolver);
  suggestions.lab_pairs = suggestions.lab_pairs.map((p) => ({ ...p, clue: p.clue ? renamed.get(p.clue) ?? p.clue : null }));

  // section 8 of Part C, after the clues so that "Revealed By" can name one of them
  const sheets = parseCharacters(split.characterSheets, {
    people: people.persons,
    evidence: new Set(ev.evidence.map((e) => e.key)),
    posts: docs.posts,
    clues: new Set([...clues.map((c) => c.key), ...box.containers.map((c) => c.key)]),
    renamedClues: renamed,
  }, split.misplacedSheets);

  const extraction: Extraction = {
    case: {
      case_number: cover.case_number ?? MISSING,
      title: cover.title ?? MISSING,
      case_type: cover.case_type ?? MISSING,
      priority: cover.priority,
      incident_at: cover.incident?.iso ?? null,
      incident_location: cover.incident_location,
      victim,
      official_status: cover.official_status,
      file_reference: cover.file_reference,
    },
    summaries,
    documents: split.documents.filter((d) => d.no).map((d) => ({
      no: d.no!, ref: docRef(d), title: d.title, part: d.part, date_added: dates.get(d.no!) ?? null,
    })),
    persons: people.persons.map((p) => ({ ...p, interrogable: null })),   // null = the default rule (no guess here)
    connections: people.connections,
    scenes: ev.scenes,
    evidence: ev.evidence,
    containers: box.containers,
    statements: docs.statements,
    reports: docs.reports,
    observations: docs.observations,
    posts: docs.posts,
    ground_truth: groundTruth,
    clue_candidates: clues,
    characters: sheets.characters,
    characters_rejected: sheets.rejected,
    suggestions,
    issues: [
      ...placeholderIssues(blocks),
      ...warnings.map((w) => ({ level: "warning" as const, code: "READER_WARNING", message: w, location: null })),
      ...split.issues, ...cover.issues, ...people.issues, ...ev.issues, ...box.issues, ...docs.issues, ...gt.issues, ...sheets.issues,
    ],
    unclassified: docs.unclassified,
  };

  // the algorithm must always produce a valid shape; if not, it is a bug, not a bad file
  const check = extractionSchema.safeParse(extraction);
  if (!check.success) {
    throw new Error("Internal error: the extraction does not match the schema: " +
      check.error.issues.slice(0, 5).map((x) => `${x.path.join(".")}: ${x.message}`).join("; "));
  }
  return check.data;
}

export { readFields };
