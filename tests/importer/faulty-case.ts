import { readFileSync } from "node:fs";
import { repack, unpack } from "./mutate.js";

/* The example case with ONE mistake of an author at a time (a real .docx): one for every kind of reading error.
   `lost` = what the file said and the case will not have. To try the Import Review by hand:
     npx tsx tests/importer/faulty-case.ts <output.docx>      several mistakes in one file */

const EXAMPLE = "tests/importer/template/QADIYA_Case_Example.docx";
type Swap = [from: string, to: string, where?: number | string];   // the nth text run that starts with `from`, or the first one after a text

export async function withMistakes(swaps: Swap[], drop: string[] = []): Promise<Buffer> {
  const example = readFileSync(EXAMPLE);
  const parts = await unpack(example);
  let document = parts.document;
  for (const [from, to, where = 1] of swaps) {
    const nth = typeof where === "number" ? where : 1;
    const after = typeof where === "string" ? document.indexOf(`${where}</w:t>`) : 0;
    let n = 0, done = false;
    document = document.replace(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g, (m, a, t: string, c, at: number) => {
      if (at < after || !t.startsWith(from) || ++n !== nth) return m;
      done = true;
      return a + to + t.slice(from.length) + c;
    });
    if (!done) throw new Error(`faulty-case: "${from}" (${where}) is not in the example`);
  }
  for (const title of drop) {                              // a whole paragraph or title goes away
    const at = document.indexOf(`${title}</w:t>`);
    if (at < 0) throw new Error(`faulty-case: "${title}" is not in the example`);
    const from = Math.max(document.lastIndexOf("<w:p>", at), document.lastIndexOf("<w:p ", at));
    document = document.slice(0, from) + document.slice(document.indexOf("</w:p>", at) + 6);
  }
  return repack(example, { ...parts, document });
}

export interface Mistake { code: string; action: "fix" | "exclude" | "block"; swaps: Swap[]; drop?: string[]; lost?: string }
export const MISTAKES: Mistake[] = [
  // corrected in the review
  { code: "MISSING_CASE_NUMBER", action: "fix", swaps: [["Case Number", "Num"]] },
  { code: "MISSING_TITLE", action: "fix", swaps: [], drop: ["&quot;The Bakery&quot;", "CASE FILE"] },
  { code: "CHARGED_AND_ELIMINATED", action: "fix", swaps: [["Hatem Saleh", "Rami Qadri", 2]] },
  { code: "CONTAINER_KIND_UNKNOWN", action: "fix", swaps: [["Pocket diary of Saeed Qadri", "Wooden thing"]] },
  // left out on purpose
  { code: "DUPLICATE_EVIDENCE_CODE", action: "exclude", swaps: [["E-02", "E-01"]], lost: "Empty cash drawer" },
  { code: "EXHIBIT_ROW_INCOMPLETE", action: "exclude", swaps: [["E-02", "none"]], lost: "Empty cash drawer" },
  { code: "UNKNOWN_STATEMENT_PERSON", action: "exclude", swaps: [["Statement of: Mariam Daoud", "Initial statement"]], lost: "I heard a car stop in the alley" },
  { code: "POST_NOT_READ", action: "exclude", swaps: [["Post by: Rami Qadri", "A post of Rami"]], lost: "Good night, early day tomorrow." },
  { code: "UNRESOLVED_TAG", action: "exclude", swaps: [["Saeed Qadri", "Nobody Known", "Tagged: "]], lost: "Nobody Known" },
  { code: "DUPLICATE_PERSON_REF", action: "exclude", swaps: [["P-04", "P-03"]], lost: "Mariam Daoud" },
  { code: "UNKNOWN_ELIMINATED", action: "exclude", swaps: [["Hatem Saleh", "Nobody Known", 2]], lost: "Arrived at 05:30, after the death." },
  { code: "BAD_TIMELINE_TIME", action: "exclude", swaps: [["04:30", "dawn"]], lost: "Rami Qadri strikes Saeed Qadri with the rolling pin" },
  { code: "TIMELINE_WITHOUT_PROOF", action: "exclude", swaps: [["E-04", "—", 2]], lost: "Rami Qadri leaves through the back door" },
  { code: "TIMELINE_SEVERAL_PROOFS", action: "exclude", swaps: [["E-04", "E-04 and E-05", 2]], lost: "E-04 and E-05" },
  { code: "UNKNOWN_EVIDENCE_IN_SOLUTION", action: "exclude", swaps: [["E-04 and E-05 — ", "E-04 and E-55 — "]], lost: "E-55" },
  { code: "UNKNOWN_POST_IN_SOLUTION", action: "exclude", swaps: [["Post by Rami Qadri (00:05)", "Post by Hatem Saleh (00:05)"]], lost: "Post by Hatem Saleh" },
  { code: "UNKNOWN_STATEMENT_IN_SOLUTION", action: "exclude", swaps: [["Post by Rami Qadri (00:05)", "Statement S77"]], lost: "Statement S77" },
  { code: "AMBIGUOUS_STATEMENT_REF", action: "exclude", swaps: [["Post by Rami Qadri (00:05)", "Statement of Rami Qadri"]], lost: "Statement of Rami Qadri" },
  { code: "PROOF_WITHOUT_REFERENCE", action: "exclude", swaps: [["E-06 — The diary", "Diary — The diary"]], lost: "asked him for money again the day before" },
  { code: "UNREADABLE_RELATIONSHIP", action: "exclude", swaps: [["Rami Qadri killed Saeed", "The son killed Saeed"]], lost: "The son killed Saeed Qadri" },
  { code: "UNKNOWN_PART_C_SECTION", action: "exclude", swaps: [["3. Persons Eliminated", "3. Other"]], lost: "Arrived at 05:30, after the death." },
  { code: "SOLUTION_TEXT_NOT_READ", action: "exclude", swaps: [["Person", "Colour", "3. Persons Eliminated"]], lost: "Arrived at 05:30, after the death." },
  // only a corrected Word file
  { code: "UNKNOWN_CULPRIT", action: "block", swaps: [["Rami Qadri", "Nobody Known", "2. Persons Charged"]] },
  { code: "NO_PERSONS_TABLE", action: "block", swaps: [["Status", "Zzz"]] },
  { code: "NAME_TOO_SHORT", action: "block", swaps: [["Post by: Rami Qadri", "Post by: X"]] },
  { code: "DUPLICATE_DOCUMENT_NO", action: "block", swaps: [["A6. ", "A5. "]] },
  { code: "PLACEHOLDER_LEFT", action: "block", swaps: [["Homicide", "[Type]"], ["High", "[Priority]"], ["Closed", "[Status]"]] },
  { code: "FINAL_REPORT_INCOMPLETE", action: "block", swaps: [["5. Reconstruction of Events", "5. Zzz"]] },
  { code: "NO_TIMELINE_TABLE", action: "block", swaps: [["5. Reconstruction of Events", "5. Zzz"]] },
  { code: "NO_PRINCIPAL_EVIDENCE", action: "block", swaps: [["E-03 — The camera", "The camera"], ["E-04 and E-05 — ", ""]] },
];

/** several mistakes in one file, all of which can be settled in the review */
export const reviewable = () => withMistakes([
  ["E-02", "E-01"], ["Statement of: Mariam Daoud", "Initial statement"], ["04:30", "dawn"], ["3. Persons Eliminated", "3. Other"], ["Case Number", "Num"],
]);
if (process.argv[1]?.endsWith("faulty-case.ts") && process.argv[2]) (await import("node:fs")).writeFileSync(process.argv[2], await reviewable());
