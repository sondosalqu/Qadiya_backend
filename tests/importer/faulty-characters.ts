import { readFileSync } from "node:fs";
import { repack, unpack } from "./mutate.js";

/* The example case with ANOTHER section 8: a real .docx whose character sheets have the mistakes an author makes.
   Used by the API tests, and to try the Import Review by hand:
     npx tsx tests/importer/faulty-characters.ts <output.docx>   */

type Part = { title: string } | { text: string } | { table: string[][] };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const p = (text: string, style = "") => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
const table = (rows: string[][]) => `<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="9000"/></w:tblPr><w:tblGrid>${rows[0].map(() => '<w:gridCol w:w="2000"/>').join("")}</w:tblGrid>${
  rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${p(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;

export async function withCharacterSheets(parts: Part[]): Promise<Buffer> {
  const example = readFileSync("tests/importer/template/QADIYA_Case_Example.docx");
  const doc = await unpack(example);
  const from = doc.document.indexOf("</w:p>", doc.document.indexOf("8. Character Sheets</w:t>")) + "</w:p>".length;
  const to = doc.document.lastIndexOf("<w:sectPr");
  const xml = parts.map((q) => ("title" in q ? p(q.title, "Heading3") : "text" in q ? p(q.text) : table(q.table))).join("");
  return repack(example, { ...doc, document: doc.document.slice(0, from) + xml + doc.document.slice(to) });
}

const HEAD = ["Fact", "Disclosure", "True / Lie", "Revealed By"];
export const FAULTY: Part[] = [
  { table: [["Personality", "Nobody knows whose this is."]] },
  { title: "Character: Rami Qadri" },
  { table: [["Field", "Details"], ["Personality", "Proud and careful."], ["Voice", "Morgan"], ["Hair Style", "curly"], ["Mood", "Nervous and quick to anger."],
    ["Glasses", "Yes"], ["Glasses", "No"]] },
  { table: [HEAD,
    ["I was asleep at home.", "Free", "Lie", "—"],
    ["I never went near the bakery.", "When Confronted", "Lie", "E-03"],
    ["I parked in the alley behind the bakery.", "When Confronted", "False", "E-99"],
    ["", "Free", "True", "—"],
    ["I owe money to three people.", "Sometimes", "True", "—"],
    ["I asked my father for money.", "When Confronted", "True", "—"],
    ["I wear size 43.", "Free", "True", "E-04"],
    ["I threw the shoes away.", "When Confronted", "True", "E-04 and E-05"],
    ["I lied to the police.", "When Confronted", "True", "Statement of Hatem Saleh"],
  ] },
  { text: "Rami is left-handed." },
  { title: "Character: Hatem Salih" },
  { table: [["Personality", "Honest and shy."], ["Voice", "Puck"]] },
  { table: [HEAD, ["I found Mr. Saeed on the floor.", "Free", "True", "—"], ["Rami argued with his father.", "Free", "Yes", "—"]] },
  { title: "Character: R. Qadri" },
  { table: [["Fact", "Disclosure", "Revealed By"], ["The second sheet of Rami.", "Never", "—"]] },
];

if (process.argv[1]?.endsWith("faulty-characters.ts") && process.argv[2])
  (await import("node:fs")).writeFileSync(process.argv[2], await withCharacterSheets(FAULTY));
