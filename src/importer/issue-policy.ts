/* =====================================================================
   What each reading issue means for saving the case. The import service decides from this table and from
   the SIGNED original (import-original.ts), never from the list of issues the client sends back.

     fix      a wrong value the admin can correct in the review. It is looked for again in the edited case
              (liveProblems below), so it goes away only when it was really corrected.
     exclude  something written in the file is not in the case. The issue keeps the text (`original`), its
              place and the reason; the admin leaves it out on purpose (Review changes) or uploads a
              corrected Word file.
     block    nothing in the review can repair it: only a corrected Word file.
     note     nothing was lost: information for the admin.

   An error that is not in this table blocks the save. tests/importer/issue-policy.test.ts checks that every
   code the reader can produce is here.
   ===================================================================== */
export type IssueAction = "fix" | "exclude" | "block" | "note";

export const ISSUE_POLICY: Record<string, IssueAction> = {
  // corrected in the review
  MISSING_CASE_NUMBER: "fix", MISSING_TITLE: "fix", CHARGED_AND_ELIMINATED: "fix", CONTAINER_KIND_UNKNOWN: "fix",

  // left out of the case
  DUPLICATE_EVIDENCE_CODE: "exclude", EXHIBIT_ROW_INCOMPLETE: "exclude",
  UNKNOWN_STATEMENT_PERSON: "exclude", EMPTY_STATEMENT: "exclude",
  UNKNOWN_POST_AUTHOR: "exclude", POST_NOT_READ: "exclude", UNRESOLVED_TAG: "exclude", NO_OBSERVATIONS_TABLE: "exclude",
  PERSON_REF_CONFLICT: "exclude", DUPLICATE_PERSON_REF: "exclude", UNRESOLVED_RELATIONSHIP: "exclude",
  UNKNOWN_EVIDENCE_IN_SOLUTION: "exclude", UNKNOWN_STATEMENT_IN_SOLUTION: "exclude", UNKNOWN_POST_IN_SOLUTION: "exclude",
  AMBIGUOUS_STATEMENT_REF: "exclude", PROOF_WITHOUT_REFERENCE: "exclude", UNKNOWN_ELIMINATED: "exclude",
  BAD_TIMELINE_TIME: "exclude", TIMELINE_WITHOUT_PROOF: "exclude", TIMELINE_SEVERAL_PROOFS: "exclude",
  UNREADABLE_RELATIONSHIP: "exclude", UNKNOWN_PART_C_SECTION: "exclude", SOLUTION_TEXT_NOT_READ: "exclude",
  CHARACTER_TEXT_IGNORED: "exclude",

  // only a corrected Word file
  PLACEHOLDER_LEFT: "block",                       // as an error (3 or more); one or two are a warning, see actionOf
  NO_PERSONS_TABLE: "block", NAME_TOO_SHORT: "block", DUPLICATE_DOCUMENT_NO: "block",
  FINAL_REPORT_OUTSIDE_PART_C: "block", MISSING_PART_C: "block", MISSING_FINAL_REPORT: "block",
  MULTIPLE_FINAL_REPORTS: "block", FINAL_REPORT_INCOMPLETE: "block",
  NO_NARRATIVE: "block", UNKNOWN_CULPRIT: "block", NO_CULPRIT: "block", NO_TIMELINE_TABLE: "block",
  EMPTY_TIMELINE: "block", NO_PRINCIPAL_EVIDENCE: "block",

  // information
  READER_WARNING: "note", NO_HEADINGS: "note", PART_MISMATCH: "note", GENERIC_REPORT: "note", UNCLASSIFIED_DOCUMENT: "note", NO_COVER: "note",
  UNKNOWN_PRIORITY: "note", MISSING_PRIORITY: "note", BAD_DATE: "note", UNKNOWN_VICTIM: "note",
  NAME_SPELLING_VARIANT: "note", BAD_PERSON_REF: "note", NO_PERSONS_REGISTER: "note", NEW_PERSON_FROM_POST: "note",
  NO_VICTIM: "note", SHORT_NAME: "note", CONTAINER_NOT_BUILT: "note", GUESSED_MEDIA_TYPE: "note",
  ENRICHMENT_WITHHELD: "note", UNKNOWN_EVIDENCE_CODE: "note", TIMELINE_ORDER: "note",
};

export function actionOf(issue: { level: "error" | "warning"; code: string }): IssueAction {
  const known = Object.hasOwn(ISSUE_POLICY, issue.code) ? ISSUE_POLICY[issue.code] : undefined;
  if (issue.level === "error") return known === undefined || known === "note" ? "block" : known;
  return known === "exclude" ? "exclude" : "note";
}

// ---------- "fix": looked for in the case as it is now ----------
export const MISSING = "(missing)";
const isMissing = (s: string) => !s.trim() || s.trim().toLowerCase() === MISSING;

export interface LiveProblem { level: "error" | "warning"; code: string; message: string; path: string }
interface Live {
  case: { case_number: string; title: string; case_type: string };
  persons: { key: string; name: string }[];
  evidence: { key: string; found_in: string | null }[];
  containers: { evidence: string }[];
  ground_truth: { culprits: { person: string }[]; eliminated: { person: string }[] } | null;
}
export function liveProblems(x: Live): LiveProblem[] {
  const out: LiveProblem[] = [];
  const add = (level: LiveProblem["level"], code: string, message: string, path: string) => out.push({ level, code, message, path });
  if (isMissing(x.case.case_number)) add("error", "MISSING_CASE_NUMBER", "The case has no Case Number.", "case.case_number");
  if (isMissing(x.case.title)) add("error", "MISSING_TITLE", "The case has no title.", "case.title");
  if (isMissing(x.case.case_type)) add("warning", "MISSING_CASE_TYPE", "The case has no Case Type.", "case.case_type");
  x.ground_truth?.eliminated.forEach((e, i) => {
    if (x.ground_truth!.culprits.some((c) => c.person === e.person))
      add("error", "CHARGED_AND_ELIMINATED", `${x.persons.find((p) => p.key === e.person)?.name ?? e.person} is both charged and eliminated.`, `ground_truth.eliminated.${i}.person`);
  });
  x.evidence.forEach((e, i) => {
    if (e.found_in && x.evidence.some((b) => b.key === e.found_in) && !x.containers.some((c) => c.evidence === e.found_in))
      add("error", "CONTAINER_KIND_UNKNOWN", `${e.key} is found in ${e.found_in}, which is not a device, document, book or CCTV system. Clear "Found in", or correct the Word file.`, `evidence.${i}.found_in`);
  });
  return out;
}
