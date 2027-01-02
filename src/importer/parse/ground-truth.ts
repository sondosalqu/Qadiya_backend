import type { Block } from "../read-docx.js";
import type { DocSection, SplitIssue, SplitResult, SubSection } from "../split.js";
import { FINAL_REPORT_SECTIONS } from "../split.js";
import { findTable, cellOf, listRows, writtenOf, withoutHeader } from "../util/fields.js";
import { codesIn } from "../util/codes.js";
import { parseTime } from "../util/dates.js";
import type { NameResolver } from "../util/names.js";

/* =====================================================================
   PARSER — PART C: the Final Investigation Report  →  the GROUND TRUTH

   Reads, by section (synonyms accepted):
     Summary of Findings            → narrative
     Persons Charged                → culprits
     Persons Eliminated             → eliminated (+ proofs)
     Evidence Not Connected         → red herrings
     Reconstruction of Events       → true timeline (each event needs ONE proof)
                                      a table, or lines "05:40 — event — E-04"
     Principal / Corroborating      → evidence supporting the charges
     Established Relationships      → "<person> <verb> <person | object> (E-xx)"

   Then INFERS the clue candidates — the admin never writes "critical":
     principal evidence      → critical
     corroborating evidence  → supporting
     not connected           → red_herring
   Everything referenced must exist (person, exhibit, statement, post);
   otherwise it is an error, because scoring would be wrong.
   ===================================================================== */

export type ItemRef =
  | { kind: "person"; key: string } | { kind: "evidence"; key: string } | { kind: "statement"; key: string }
  | { kind: "post"; key: string } | { kind: "scene"; key: string } | { kind: "report"; key: string }
  | { kind: "connection"; key: string };

export interface GroundTruthOut {
  narrative: string;
  culprits: { person: string; role: string; charge: string }[];
  eliminated: { person: string; reason: string; established_by: ItemRef[] }[];
  not_connected: { ref: ItemRef | null; text: string }[];
  timeline: { seq: number; time: string; event: string; established_by: ItemRef }[];
  principal_evidence: { refs: ItemRef[]; explanation: string }[];
  corroborating_evidence: { refs: ItemRef[]; explanation: string }[];
  relationships: { from: string; verb: string; to: { kind: "person"; key: string } | { kind: "object"; name: string }; evidence: string | null }[];
}

export interface ClueCandidateOut {
  key: string; title: string; refs: ItemRef[];
  importance: "critical" | "supporting" | "red_herring"; reason: string; confidence: number;
}

export interface GroundTruthResult {
  ground_truth: GroundTruthOut | null;
  clue_candidates: ClueCandidateOut[];
  issues: SplitIssue[];
}

// what already exists, so references can be checked
export interface KnownItems {
  resolver: NameResolver;
  evidence: Set<string>;
  statements: Set<string>;
  statementOwners?: { key: string; person: string }[];   // to read "Statement of Fares Odeh"
  posts: { key: string; author: string; posted_at: string | null }[];
}

const textOf = (b: Block) => (b.kind === "table" ? b.rows.map((r) => r.join(" | ")).join("\n") : b.text);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
// a person's name written in the solution, with an optional title in front: "Fares Odeh", "Dr. Clara Mercer"
const NAME = String.raw`(?:(?:Dr|Mr|Mrs|Ms|Prof|Det|Sgt|Cpl|Lt|Capt|Col|Insp)\.?\s+)?[A-Z][\w'-]*(?:\s+[A-Z][\w'-]*)*`;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export function parseGroundTruth(split: SplitResult, known: KnownItems): GroundTruthResult {
  const issues: SplitIssue[] = [];
  const report = split.documents.find((d) => d.part === "C" && d.kind === "final_report");
  if (!report) return { ground_truth: null, clue_candidates: [], issues };      // the splitter already reported it
  const where = (s: string) => `${report.no ?? "C"} > ${s}`;
  // `original` = the whole line or row, when all or part of it does not reach the ground truth
  const add = (level: SplitIssue["level"]) => (code: string, message: string, s: string, original?: string) => {
    if (original && issues.some((i) => i.code === code && i.message === message && i.location === where(s) && i.original === original)) return;
    issues.push({ level, code, message, location: where(s), ...(original ? { original } : {}) });
  };
  const err = add("error"), warn = add("warning");

  // ---------- find each section by its title (with synonyms) ----------
  const find = (words: string[], except: string[] = []): SubSection | undefined =>
    report.subsections.find((s) => words.some((w) => norm(s.title).includes(w)) && !except.some((w) => norm(s.title).includes(w)));
  const synonyms = (name: string) => FINAL_REPORT_SECTIONS.find((x) => x.name === name)!.words;

  const sSummary = find(synonyms("Summary of Findings"));
  const sCharged = find(synonyms("Persons Charged"));
  const sEliminated = find(synonyms("Persons Eliminated"));
  const sNotConnected = find(synonyms("Evidence Not Connected to the Crime"));
  const sTimeline = find(synonyms("Reconstruction of Events"));
  const sPrincipal = find(["principal evidence", "main evidence", "key evidence"]);
  const sCorroborating = find(["corroborating evidence", "corroborating", "additional evidence", "other evidence", "secondary evidence", "further evidence"]);
  const sSupporting = find(synonyms("Evidence Supporting the Charges"), ["principal", "corroborating"]);
  const sRelations = find(synonyms("Established Relationships"));

  // ---------- references: "E-13 and E-21", "Statement S03", "Post by Laila Haddad (22:40)" ----------
  function refsIn(text: string, s: string, written: string): ItemRef[] {
    const out: ItemRef[] = [];
    const add = (r: ItemRef) => { if (!out.some((x) => x.kind === r.kind && x.key === r.key)) out.push(r); };
    for (const code of codesIn(text)) {                              // "E-13", "E13", "Exhibit 13", "Exhibits 4 and 5"
      if (known.evidence.has(code)) add({ kind: "evidence", key: code });
      else err("UNKNOWN_EVIDENCE_IN_SOLUTION", `The solution refers to ${code}, which does not exist.`, s, written);
    }
    for (const m of text.matchAll(new RegExp(String.raw`\b[Ss]tatement of\s+(${NAME})`, "g"))) {   // "Statement of Fares Odeh", "... of Dr. Clara Mercer"
      const who = known.resolver.resolve(m[1]);
      const own = (known.statementOwners ?? []).filter((x) => x.person === who.key);
      if (!who.key || !own.length) { err("UNKNOWN_STATEMENT_IN_SOLUTION", `The solution refers to "${m[0]}", which matches no statement.`, s, written); continue; }
      if (own.length > 1) warn("AMBIGUOUS_STATEMENT_REF", `"${m[0]}" could mean ${own.map((x) => x.key).join(" or ")}; ${own[0].key} was used. Write the statement number to be exact.`, s, written);
      add({ kind: "statement", key: own[0].key });
    }
    for (const m of text.matchAll(/\b(?:statement\s+)?(S\d{2,})\b/gi)) {
      const key = m[1].toUpperCase();
      if (known.statements.has(key)) add({ kind: "statement", key });
      else err("UNKNOWN_STATEMENT_IN_SOLUTION", `The solution refers to statement ${key}, which does not exist.`, s, written);
    }
    for (const m of text.matchAll(new RegExp(String.raw`\b[Pp]ost by\s+(${NAME})\s*(?:\(([^)]*)\))?`, "g"))) {
      const who = known.resolver.resolve(m[1]);
      const candidates = known.posts.filter((p) => p.author === who.key);
      const hint = (m[2] ?? "").toLowerCase();
      const pick = candidates.length === 1 ? candidates[0] : candidates.find((p) => {
        if (!p.posted_at || !hint) return false;
        const hhmm = p.posted_at.slice(11, 16);
        const [, mo, d] = p.posted_at.slice(0, 10).split("-").map(Number);
        return hint.includes(hhmm) || (hint.includes(MONTHS[mo - 1]) && hint.includes(String(d)));
      });
      if (pick) add({ kind: "post", key: pick.key });
      else err("UNKNOWN_POST_IN_SOLUTION", `The solution refers to "${m[0]}", which matches no post.`, s, written);
    }
    return out;
  }

  // a list section: one bullet / paragraph per item  →  "E-11 — explanation"
  const items = (s?: SubSection) => (s?.blocks ?? []).filter((b) => b.kind === "paragraph").map((b) => (b as { text: string }).text);
  const explanationOf = (t: string) => t.replace(/^([^—–]*?)\s+[—–-]\s+/, "").trim() || t;
  const proofList = (s: SubSection | undefined, label: string) => items(s).map((t) => {
    const lead = /^(.*?)\s+[—–]\s+/.exec(t)?.[1] ?? t;               // refs are named before the dash
    const refs = refsIn(lead, label, t);
    if (!refs.length) warn("PROOF_WITHOUT_REFERENCE", `"${t.slice(0, 60)}…" names no exhibit, statement or post, so it is not used.`, label, t);
    return { refs, explanation: explanationOf(t) };
  }).filter((x) => x.refs.length);

  // ---------- 1. narrative ----------
  const narrative = items(sSummary).join("\n\n");
  if (!narrative) err("NO_NARRATIVE", "The Summary of Findings is empty.", "Summary of Findings");

  // ---------- 2. culprits ----------
  const culprits: GroundTruthOut["culprits"] = [];
  const charged = findTable(sCharged?.blocks ?? [], {
    person: { words: ["Person", "Name", "Accused"], required: true },
    charge: { words: ["Charge", "Charges", "Offence"] },
    role: { words: ["Role", "Part"] },
  });
  const chargedRows = charged
    ? charged.rows.map((r) => ({ name: cellOf(r, charged.col.person) ?? "", charge: cellOf(r, charged.col.charge) ?? "", role: cellOf(r, charged.col.role) ?? "" }))
    : items(sCharged).map((t) => { const [name, ...rest] = t.split(/\s+[—–-]\s+|\s+is charged\s+/); return { name, charge: rest.join(" — "), role: "" }; });
  for (const c of chargedRows) {
    const written = [c.name, c.charge, c.role].filter(Boolean).join(" | ");
    if (!written) continue;                                          // an empty row
    const r = known.resolver.resolve(c.name);
    if (!r.key || r.confidence < 0.9) { err("UNKNOWN_CULPRIT", `The charged person "${c.name}" is not a known person.`, "Persons Charged", written); continue; }
    const role = c.role || (/accomplice/i.test(c.charge) ? "Accomplice" : "Murderer");
    culprits.push({ person: r.key, role, charge: c.charge });
  }
  if (!culprits.length) err("NO_CULPRIT", "The report charges nobody.", "Persons Charged");

  // ---------- 3. eliminated ----------
  const eliminated: GroundTruthOut["eliminated"] = [];
  const elim = findTable(sEliminated?.blocks ?? [], {
    person: { words: ["Person", "Name"], required: true },
    reason: { words: ["Reason for Elimination", "Reason", "Why"] },
    by: { words: ["Established By", "Proof", "Evidence", "Source"] },
  });
  // a table, or lines "Issa Hantouli — at the gate desk all evening (E-05)"
  const elimRows = elim ? elim.rows : listRows(sEliminated?.blocks ?? [], 2).map(({ cells }) => [cells[0], cells.slice(1).join(" — "), cells.slice(1).join(" ")]);
  const ec = elim ? elim.col : { person: 0, reason: 1, by: 2 };
  for (const row of elimRows) {
    if (!row.some((c) => /[\p{L}\p{N}]/u.test(c))) continue;         // an empty row
    const name = cellOf(row, ec.person) ?? "";
    const r = known.resolver.resolve(name);
    if (!r.key || r.confidence < 0.9) { warn("UNKNOWN_ELIMINATED", `"${name}" is not a known person.`, "Persons Eliminated", row.join(" | ")); continue; }
    if (culprits.some((c) => c.person === r.key))
      err("CHARGED_AND_ELIMINATED", `${name} is both charged and eliminated.`, "Persons Eliminated");
    eliminated.push({ person: r.key, reason: cellOf(row, ec.reason) ?? "", established_by: refsIn(cellOf(row, ec.by) ?? "", "Persons Eliminated", row.join(" | ")) });
  }

  // ---------- 4. not connected (red herrings) ----------
  const not_connected = items(sNotConnected).map((t) => {
    const refs = refsIn(/^(.*?)\s+[—–]\s+/.exec(t)?.[1] ?? "", "Evidence Not Connected", t);
    return { ref: refs[0] ?? null, text: t };
  });

  // ---------- 5. true timeline ----------
  const timeline: GroundTruthOut["timeline"] = [];
  const tl = findTable(sTimeline?.blocks ?? [], {
    seq: { words: ["Seq.", "Seq", "No.", "#", "Order", "Step"] },
    time: { words: ["Time", "When", "Hour"], required: true },
    event: { words: ["Event", "What Happened", "Action", "Description"], required: true },
    by: { words: ["Established By", "Proof", "Evidence", "Source", "Supporting Exhibit", "Supporting Evidence", "Exhibit", "Exhibits", "Based On", "Reference", "Ref."], required: true },
  });
  // no table: lines that START with a time — "05:40 — Jamal Khoury enters the vineyard — E-04"
  const tlLines = tl ? [] : listRows(sTimeline?.blocks ?? [], 3).filter(({ cells }) => /^\d{1,2}[:.]\d{2}\b|^\d{4}\s*h/i.test(cells[0]));
  const tlRows = tl ? tl.rows : tlLines.map(({ cells }) => ["", cells[0], cells.slice(1, -1).join(" — "), cells[cells.length - 1]]);
  const tc = tl ? tl.col : { seq: 0, time: 1, event: 2, by: 3 };
  if (!tlRows.length) err("NO_TIMELINE_TABLE", "The Reconstruction of Events needs a table (Time | Event | Established By) or lines such as \"22:40 — event — E-04\".", "Reconstruction of Events");
  tlRows.forEach((row, n) => {
    if (!row.some((c) => /[\p{L}\p{N}]/u.test(c))) return;           // an empty row
    const written = row.filter(Boolean).join(" | ");
    const t = parseTime(cellOf(row, tc.time) ?? "");
    const event = cellOf(row, tc.event) ?? "";
    const refs = refsIn(cellOf(row, tc.by) ?? "", "Reconstruction of Events", written);
    if (!t) { err("BAD_TIMELINE_TIME", `Event "${event}" has no readable time.`, "Reconstruction of Events", written); return; }
    if (!refs.length) { err("TIMELINE_WITHOUT_PROOF", `Event "${event}" has no proof (exhibit, statement or post).`, "Reconstruction of Events", written); return; }
    if (refs.length > 1) warn("TIMELINE_SEVERAL_PROOFS", `Event "${event}" names several proofs; the first one (${refs[0].key}) is used.`, "Reconstruction of Events", written);
    const given = Number(cellOf(row, tc.seq));
    const seq = Number.isInteger(given) && given > 0 ? given : n + 1;
    timeline.push({ seq, time: `${String(t.h).padStart(2, "0")}:${String(t.mi).padStart(2, "0")}`, event, established_by: refs[0] });
  });
  if (tlRows.length && !timeline.length) err("EMPTY_TIMELINE", "The true timeline has no usable event.", "Reconstruction of Events");
  // events must move forward in time (a step over midnight is allowed once)
  for (let k = 1, wraps = 0; k < timeline.length; k++) {
    if (timeline[k].time < timeline[k - 1].time && ++wraps > 1)
      warn("TIMELINE_ORDER", `Event ${timeline[k].seq} (${timeline[k].time}) is earlier than the event before it.`, "Reconstruction of Events");
  }

  // ---------- 6. evidence supporting the charges ----------
  const principal_evidence = proofList(sPrincipal ?? sSupporting, "Principal Evidence");
  const corroborating_evidence = sPrincipal ? proofList(sCorroborating, "Corroborating Evidence") : [];
  if (!principal_evidence.length) err("NO_PRINCIPAL_EVIDENCE", "The report lists no evidence supporting the charges.", "Evidence Supporting the Charges");

  // ---------- 7. relationships: "<person> <verb> <person|object> (E-xx)" ----------
  const relationships: GroundTruthOut["relationships"] = [];
  for (const t of items(sRelations)) {
    const evidence = codesIn(/\(([^)]*)\)/.exec(t)?.[1] ?? "")[0] ?? null;
    const words = t.replace(/\([^)]*\)/g, "").replace(/[.;]\s*$/, "").trim().split(/\s+/);
    let from: string | null = null, used = 0;
    for (let n = Math.min(4, words.length - 1); n >= 1 && !from; n--) {
      const r = known.resolver.resolve(words.slice(0, n).join(" "));
      if (r.key && r.confidence >= 0.9) { from = r.key; used = n; }
    }
    if (!from) { warn("UNREADABLE_RELATIONSHIP", `"${t}" does not start with a known person.`, "Established Relationships", t); continue; }
    const rest = words.slice(used);
    let to: GroundTruthOut["relationships"][number]["to"] | null = null, verb = "";
    for (let n = Math.min(4, rest.length - 1); n >= 1 && !to; n--) {
      const r = known.resolver.resolve(rest.slice(rest.length - n).join(" "));
      if (r.key && r.confidence >= 0.9) { to = { kind: "person", key: r.key }; verb = rest.slice(0, rest.length - n).join(" "); }
    }
    if (!to) { verb = rest[0] ?? ""; to = { kind: "object", name: rest.slice(1).join(" ") }; }
    if (to.kind === "object" && !to.name) { warn("UNREADABLE_RELATIONSHIP", `"${t}" does not say whom or what it is about.`, "Established Relationships", t); continue; }
    if (evidence && !known.evidence.has(evidence))
      err("UNKNOWN_EVIDENCE_IN_SOLUTION", `The solution refers to ${evidence}, which does not exist.`, "Established Relationships", t);
    relationships.push({ from, verb: verb.toLowerCase(), to, evidence: evidence && known.evidence.has(evidence) ? evidence : null });
  }

  const ground_truth: GroundTruthOut = { narrative, culprits, eliminated, not_connected, timeline,
                                         principal_evidence, corroborating_evidence, relationships };

  // ---------- whatever else Part C says ----------
  // (warnings, because the case may be complete without it; but the admin has to confirm each one, see issue-policy)
  // nothing of the solution disappears in silence: a section with an unknown title (or a second one with the same
  // title), text inside a known section that its reader does not use, and any other document of Part C
  const lost = (code: string, message: string, s: string, original: string) => { if (/[\p{L}\p{N}]/u.test(original)) warn(code, message, s, original); };
  const isTable = (b: Block) => b.kind === "table";
  const unused = (s: SubSection | undefined, used: (b: Block) => boolean) => {
    if (s) lost("SOLUTION_TEXT_NOT_READ", `Part of "${s.title}" is not in the form this section needs, so it is not read.`, s.title, writtenOf(s.blocks.filter((b) => !used(b))));
  };
  const onlyText = (b: Block) => b.kind === "paragraph";
  for (const s of [sSummary, sNotConnected, sPrincipal ?? sSupporting, sRelations]) unused(s, onlyText);
  if (sPrincipal) { unused(sCorroborating, onlyText); if (sSupporting && sSupporting !== sPrincipal) unused(sSupporting, () => false); }
  unused(sCharged, (b) => (charged ? b === charged.block : !isTable(b)));
  const elimLines = new Set(elim ? [] : listRows(sEliminated?.blocks ?? [], 2).map((r) => r.block));
  unused(sEliminated, (b) => (elim ? b === elim.block : elimLines.has(b)));
  const timeLines = new Set(tlLines.map((r) => r.block));
  unused(sTimeline, (b) => (tl ? b === tl.block : timeLines.has(b)));

  const read = new Set([sSummary, sCharged, sEliminated, sNotConnected, sTimeline, sPrincipal, sSupporting, sRelations, ...(sPrincipal ? [sCorroborating] : [])]);
  for (const s of report.subsections) if (!read.has(s) && s.blocks.length)
    lost("UNKNOWN_PART_C_SECTION", `"${s.title}" is not a section of the Final Investigation Report (or is written twice), so it is not read.`, s.title, [s.title, writtenOf(s.blocks)].join("\n"));
  // the header table and a stamp such as "CONFIDENTIAL — NOT PART OF THE INVESTIGATION FILE" say nothing about the case
  const intro = withoutHeader(report.head).filter((b) => !(isTable(b) && b.kind === "table" && b.rows.some((r) => /^document\s*(type|ref)/i.test(r[0] ?? ""))) && !/^(?:strictly\s+)?confidential\b/i.test(writtenOf([b])));
  lost("SOLUTION_TEXT_NOT_READ", "Text before the first section of the Final Investigation Report is not read.", report.title, writtenOf(intro));
  const more = [...split.documents.filter((d) => d.part === "C" && d !== report).map((d) => ({ title: d.title, no: d.no, blocks: d.head, subs: d.subsections })),
                ...split.dividers.filter((d) => d.part === "C").map((d) => ({ title: d.title, no: null, blocks: d.blocks, subs: d.subsections }))];
  for (const d of more) {
    const text = [writtenOf(d.blocks), ...d.subs.flatMap((s) => [s.title, writtenOf(s.blocks)])].filter(Boolean).join("\n");
    if (/[\p{L}\p{N}]/u.test(text)) issues.push({ level: "warning", code: "UNKNOWN_PART_C_SECTION", location: d.no ?? "C", original: [d.title, text].join("\n"),
      message: `"${d.title}" is in Part C but is not the Final Investigation Report, so it is not read.` });
  }

  // ---------- INFERENCE: clue candidates and their importance ----------
  const clue_candidates: ClueCandidateOut[] = [];
  const keyOf = (refs: ItemRef[]) => "CL-" + refs.map((r) => r.key.replace(/-/g, "")).join("-");
  const addClue = (refs: ItemRef[], title: string, importance: ClueCandidateOut["importance"], reason: string) => {
    const key = keyOf(refs);
    if (clue_candidates.some((c) => c.key === key)) return;          // first (most important) listing wins
    clue_candidates.push({ key, title: title.length > 120 ? title.slice(0, 117) + "…" : title, refs, importance, reason, confidence: 1 });
  };
  for (const p of principal_evidence) addClue(p.refs, p.explanation, "critical", "listed as principal evidence in the Final Investigation Report");
  for (const p of corroborating_evidence) addClue(p.refs, p.explanation, "supporting", "listed as corroborating evidence in the Final Investigation Report");
  for (const n of not_connected) if (n.ref) addClue([n.ref], explanationOf(n.text), "red_herring", "listed as not connected to the crime");

  return { ground_truth, clue_candidates, issues };
}

export type { DocSection };
