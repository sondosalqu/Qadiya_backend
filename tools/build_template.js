// Builds the official QADIYA case-file template + a filled example (to prove the template works)
// + the one-page rules guide for whoever writes a case.
//   node tools/build_template.js          → docs/ (all three) and tests/importer/template/ (template + example)
//   node tools/build_template.js <folder>  → that folder only, to look at them first
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, HeadingLevel, LevelFormat,
        AlignmentType, BorderStyle, ShadingType, PageBreak, Footer, PageNumber } from "docx";

const FONT = "Arial";
const GREY = "6B7280", PH = "1D4ED8";
const bd = { style: BorderStyle.SINGLE, size: 4, color: "9CA3AF" };
const borders = { top: bd, bottom: bd, left: bd, right: bd };

// text with [placeholders] shown in blue italics (except the fixed tag [PHOTOGRAPH])
function runs(text, o = {}) {
  return text.split(/(\[[^\]]+\])/).filter(Boolean).map((part) =>
    /^\[(?!PHOTOGRAPH\])[^\]]+\]$/.test(part)
      ? new TextRun({ text: part, italics: true, color: PH, font: FONT, ...o })
      : new TextRun({ text: part, font: FONT, ...o }));
}
const H = (level, text) => new Paragraph({ heading: level, spacing: { before: 240, after: 120 }, children: runs(text) });
const P = (text) => new Paragraph({ spacing: { after: 120 }, children: runs(text) });
const B = (text) => new Paragraph({ numbering: { reference: "b", level: 0 }, spacing: { after: 60 }, children: runs(text) });
const BOLD = (text, size) => new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 120 }, children: runs(text, { bold: true, size }) });
const LINE = (label, value) => new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text: label + ": ", bold: true, font: FONT }), ...runs(value)] });
const QA = (q, a) => [new Paragraph({ children: runs("Q: " + q, { bold: true }) }), new Paragraph({ spacing: { after: 120 }, children: runs("A: " + a) })];
const BREAK = () => new Paragraph({ children: [new PageBreak()] });

function table(headers, rows, widths) {
  const total = 9360;
  const w = widths ?? headers.map(() => Math.floor(total / headers.length));
  const cell = (t, i, head) => new TableCell({
    width: { size: w[i], type: WidthType.DXA }, borders, margins: { top: 60, bottom: 60, left: 100, right: 100 },
    shading: head ? { fill: "E5E7EB", type: ShadingType.CLEAR, color: "auto" } : undefined,
    children: [new Paragraph({ children: runs(t, { bold: head, size: 20 }) })],
  });
  return new Table({ width: { size: w.reduce((a, b) => a + b, 0), type: WidthType.DXA }, columnWidths: w,
    rows: [new TableRow({ tableHeader: true, children: headers.map((h, i) => cell(h, i, true)) }),
           ...rows.map((r) => new TableRow({ children: r.map((c, i) => cell(c, i, false)) }))] });
}
const fields = (rows) => table(["Field", "Details"], rows, [3000, 6360]);
const gap = () => new Paragraph({ spacing: { after: 120 }, children: [] });

function doc(children) {
  return new Document({
    styles: {
      default: { document: { run: { font: FONT, size: 22 } } },
      paragraphStyles: [
        { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 30, bold: true, font: FONT, color: "111827" }, paragraph: { spacing: { before: 360, after: 160 }, outlineLevel: 0 } },
        { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 26, bold: true, font: FONT, color: "1F2937" }, paragraph: { spacing: { before: 240, after: 120 }, outlineLevel: 1 } },
        { id: "Heading3", name: "Heading 3", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 23, bold: true, font: FONT, color: "374151" }, paragraph: { spacing: { before: 200, after: 100 }, outlineLevel: 2 } },
      ],
    },
    numbering: { config: [{ reference: "b", levels: [{ level: 0, format: LevelFormat.BULLET, text: "\u2022", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] }] },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1270, right: 1270, bottom: 1270, left: 1270 } } },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "Page ", color: GREY, size: 18, font: FONT }), new TextRun({ children: [PageNumber.CURRENT], color: GREY, size: 18, font: FONT })] })] }) },
      children,
    }],
  });
}

// the interview voices (src/services/interview-voice.service.ts); tests/importer/template.test.ts checks that the guide names them all
const VOICES = {
  female: ["Zephyr", "Kore", "Leda", "Aoede", "Callirrhoe", "Autonoe", "Despina", "Erinome", "Laomedeia", "Achernar", "Gacrux", "Pulcherrima", "Vindemiatrix", "Sulafat"],
  male: ["Puck", "Charon", "Fenrir", "Orus", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Algenib", "Rasalgethi", "Alnilam", "Schedar", "Achird", "Zubenelgenubi", "Sadachbia", "Sadaltager"],
};

// one character sheet: the title, who they are, what they know
const sheet = (title, details, facts) => [
  H(HeadingLevel.HEADING_3, title),
  fields(details),
  gap(),
  table(["Fact", "Disclosure", "True / Lie", "Revealed By"], facts, [4660, 1700, 1100, 1900]),
];

/* =====================================================================
   THE CASE FILE — one definition, two outputs:
     v("[placeholder]", "example value")
   template mode → the placeholder,  example mode → the example value
   ===================================================================== */
function caseFile(v) {
  return [
    // ---------------- COVER ----------------
    BOLD(v("[POLICE DEPARTMENT — CRIMINAL INVESTIGATION DIVISION]", "NABLUS POLICE — CRIMINAL INVESTIGATION DIVISION"), 26),
    BOLD("CASE FILE", 36),
    BOLD(v("\"[Case Title]\"", "\"The Bakery\""), 30),
    gap(),
    fields([
      ["Case Number", v("[QD-000]", "QD-101")],
      ["Case Type", v("[Homicide]", "Homicide")],
      ["Priority", v("[Low / Medium / High / Critical]", "High")],
      ["Date of Incident", v("[Month Day, Year, HH:MM]", "October 20, 2026, approx. 04:30")],
      ["Place of Incident", v("[Place, City]", "Al-Amal Bakery, Old City, Nablus")],
      ["Victim", v("[Full Name, age, occupation]", "Saeed Qadri, 61, bakery owner")],
      ["File Opened", v("[Month Day, Year, HH:MM]", "October 20, 2026, 06:10")],
      ["Current Status", v("[Open / Closed]", "Closed")],
    ]),
    BREAK(),

    // ---------------- PART A ----------------
    H(HeadingLevel.HEADING_1, "PART A — INITIAL INVESTIGATION FILE"),

    H(HeadingLevel.HEADING_1, "A1. Incident Report"),
    fields([["Document Type", "Incident Report"], ["Prepared By", v("[Rank and Name]", "Sgt. Nour Khalil")], ["Date / Time", v("[Month Day, Year, HH:MM]", "October 20, 2026, 07:00")]]),
    gap(),
    P(v("[What happened, as the police first saw it: who called, when, what was found. 2–5 sentences. Do NOT write the solution here — players read this first.]",
        "At 05:55 on October 20, 2026, the baker's assistant called the police. The owner of Al-Amal Bakery, Saeed Qadri, was found dead in front of the big oven, with a head wound. The cash drawer was open and empty, and the back door was unlocked.")),

    H(HeadingLevel.HEADING_1, "A2. Persons Involved"),
    table(["Ref.", "Name", "Status", "Age", "Occupation", "Relation to Victim"], [
      ["P-01", v("[Full Name]", "Saeed Qadri"), "Victim", v("[00]", "61"), v("[Job]", "Bakery owner"), "—"],
      ["P-02", v("[Full Name]", "Rami Qadri"), v("[Person of Interest]", "Person of Interest"), v("[00]", "34"), v("[Job]", "Accountant"), v("[Son / Friend / ...]", "Son")],
      ["P-03", v("[Full Name]", "Hatem Saleh"), v("[Person of Interest]", "Person of Interest"), v("[00]", "27"), v("[Job]", "Baker's assistant"), v("[Relation]", "Employee")],
      ["P-04", v("[Full Name]", "Mariam Daoud"), v("[Witness]", "Witness"), v("[00]", "45"), v("[Job]", "Neighbour, shop owner"), v("[Relation]", "Neighbour")],
    ], [800, 2100, 1700, 700, 2000, 2060]),

    H(HeadingLevel.HEADING_1, v("A3. Crime Scene Examination Report — [Scene Name]", "A3. Crime Scene Examination Report — Bakery Floor")),
    fields([["Document Type", "Crime Scene Examination Report"], ["Scene", v("[Scene name, place]", "Bakery floor, Al-Amal Bakery")], ["Date / Time", v("[Month Day, Year, HH:MM]", "October 20, 2026, 06:40")]]),
    gap(),
    P(v("[PHOTOGRAPH] scene_[name].jpg — [what the photo shows]", "[PHOTOGRAPH] scene_bakery_floor.jpg — The bakery floor seen from the front door.")),
    H(HeadingLevel.HEADING_2, "Description of the Scene"),
    P(v("[Describe the place: doors, furniture, what is on the floor, what looks unusual.]",
        "A long room with the big oven at the back. Flour is spilled near the oven. A heavy rolling pin lies under the table. The back door leads to an alley.")),

    H(HeadingLevel.HEADING_1, "A4. Exhibit Register"),
    fields([["Document Type", "Exhibit Register"], ["Date / Time", v("[Month Day, Year, HH:MM]", "October 20, 2026, 09:00")]]),
    gap(),
    table(["Exhibit", "Description", "Type", "Collected", "Location", "Found In"], [
      ["E-01", v("[What it is]", "Rolling pin with blood"), v("[Object / Video / Image / Digital / Document]", "Object"), v("[HH:MM]", "07:10"), v("[Where found]", "Under the table"), "—"],
      ["E-02", v("[What it is]", "Empty cash drawer"), v("[Type]", "Object"), v("[HH:MM]", "07:15"), v("[Where found]", "Counter"), "—"],
      ["E-03", v("[What it is]", "Back alley camera recording"), v("[Type]", "Video"), v("[HH:MM]", "08:30"), v("[Where found]", "Shop of Mariam Daoud"), "—"],
      ["E-04", v("[What it is]", "Flour footprints"), v("[Type]", "Image"), v("[HH:MM]", "07:05"), v("[Where found]", "Near the back door"), "—"],
      ["E-06", v("[A laptop / USB / diary / CCTV system ...]", "Pocket diary of Saeed Qadri"), v("[Type]", "Object"), v("[HH:MM]", "07:20"), v("[Where found]", "Counter"), "—"],
      ["E-07", v("[Something stored inside it]", "Diary page, October 19"), v("[Image / Document / Video]", "Image"), v("[HH:MM]", "07:20"), v("[Where found]", "Counter"), v("[E-06 — or —]", "E-06")],
    ], [1050, 2450, 1100, 1250, 1900, 1610]),

    H(HeadingLevel.HEADING_1, "A5. Initial Statements"),
    H(HeadingLevel.HEADING_2, v("Statement of: [Full Name]", "Statement of: Rami Qadri")),
    fields([["Document Type", "Statement"], ["Status", v("[Person of Interest / Witness]", "Person of Interest")], ["Recorded At", v("[Month Day, Year, HH:MM]", "October 20, 2026, 10:00")], ["Interviewing Officer", v("[Rank and Name]", "Det. Samer Haddad")]]),
    gap(),
    ...QA(v("[Question]", "Where were you last night?"), v("[Answer]", "At home in Rafidia. I went to sleep at midnight.")),
    ...QA(v("[Question]", "How was your relationship with your father?"), v("[Answer]", "Good. We argued about money sometimes, like any family.")),
    H(HeadingLevel.HEADING_2, v("Statement of: [Full Name]", "Statement of: Hatem Saleh")),
    fields([["Document Type", "Statement"], ["Status", v("[Person of Interest / Witness]", "Person of Interest")], ["Recorded At", v("[Month Day, Year, HH:MM]", "October 20, 2026, 11:00")], ["Interviewing Officer", v("[Rank and Name]", "Det. Samer Haddad")]]),
    gap(),
    P(v("\"[The statement, in the person's own words.]\"",
        "\"I came at 05:30 as every day and found Mr. Saeed on the floor. I called the police at once. I did not touch the money.\"")),
    H(HeadingLevel.HEADING_2, v("Statement of: [Full Name]", "Statement of: Mariam Daoud")),
    fields([["Document Type", "Statement"], ["Status", v("[Witness]", "Witness")], ["Recorded At", v("[Month Day, Year, HH:MM]", "October 20, 2026, 12:00")], ["Interviewing Officer", v("[Rank and Name]", "Det. Samer Haddad")]]),
    gap(),
    P(v("\"[The statement, in the person's own words.]\"",
        "\"At about half past four I heard a car stop in the alley behind the bakery. My camera looks at the alley.\"")),

    H(HeadingLevel.HEADING_1, "A6. Open Source (Social Media) Review"),
    fields([["Document Type", "Open Source Review"], ["Date / Time", v("[Month Day, Year, HH:MM]", "October 20, 2026, 15:00")]]),
    H(HeadingLevel.HEADING_2, v("Post by: [Full Name]", "Post by: Rami Qadri")),
    LINE("Platform", v("[Facebook / Instagram / ...]", "Facebook")),
    LINE("Posted At", v("[Month Day, Year, HH:MM]", "October 20, 2026, 00:05")),
    LINE("Caption", v("\"[Text of the post]\"", "\"Good night, early day tomorrow.\"")),
    LINE("Tagged", v("[Full names, separated by commas — or delete this line]", "Saeed Qadri")),
    BREAK(),

    // ---------------- PART B ----------------
    H(HeadingLevel.HEADING_1, "PART B — SUPPLEMENTARY DOCUMENTS"),
    H(HeadingLevel.HEADING_1, v("B1. [Laboratory Report / Search Report / Records Analysis / ...]", "B1. Laboratory Report")),
    fields([["Document Type", v("[Laboratory Report]", "Laboratory Report")], ["Prepared By", v("[Name]", "Dr. Lama Odeh, Forensic Laboratory")], ["Date / Time", v("[Month Day, Year, HH:MM]", "October 22, 2026, 13:00")]]),
    gap(),
    table(["Exhibit", "Description", "Type", "Collected", "Location", "Found In"], [
      ["E-05", v("[New exhibit found in this document]", "Shoes with flour and blood on the soles"), v("[Type]", "Object"), v("[HH:MM]", "10:00"), v("[Where found]", "Car of Rami Qadri"), "—"],
    ], [1050, 2450, 1100, 1250, 1900, 1610]),
    H(HeadingLevel.HEADING_2, "Results"),
    P(v("[What the examination found.]", "The flour footprints near the back door (E-04) match the soles of the shoes (E-05). The blood on the soles is the blood of Saeed Qadri.")),

    H(HeadingLevel.HEADING_1, v("B2. Statement of: [Full Name]", "B2. Statement of: Rami Qadri (second interview)")),
    fields([["Document Type", "Statement"], ["Status", v("[Person of Interest]", "Person of Interest")], ["Recorded At", v("[Month Day, Year, HH:MM]", "October 23, 2026, 10:00")], ["Interviewing Officer", v("[Rank and Name]", "Det. Samer Haddad")]]),
    gap(),
    ...QA(v("[Question]", "The camera shows your car in the alley at 04:25. Why?"), v("[Answer]", "I went to ask my father for money. He refused and we fought.")),
    ...QA(v("[Question]", "What happened then?"), v("[Answer]", "I pushed him. He fell. I took the money and ran.")),
    BREAK(),

    // ---------------- PART C ----------------
    H(HeadingLevel.HEADING_1, "PART C — FINAL INVESTIGATION REPORT"),
    H(HeadingLevel.HEADING_2, "1. Summary of Findings"),
    P(v("[The true story in a few sentences: who did it, why, how.]",
        "Rami Qadri was in debt and asked his father for money before dawn. When Saeed Qadri refused, Rami Qadri struck him with the rolling pin, took the money from the drawer and left through the back door.")),

    H(HeadingLevel.HEADING_2, "2. Persons Charged"),
    table(["Person", "Charge", "Role"], [[v("[Full Name]", "Rami Qadri"), v("[Charge]", "Murder of Saeed Qadri; theft"), v("[Murderer / Accomplice]", "Murderer")]], [2800, 4400, 2160]),

    H(HeadingLevel.HEADING_2, "3. Persons Eliminated"),
    table(["Person", "Reason for Elimination", "Established By"], [[v("[Full Name]", "Hatem Saleh"), v("[Why this person is innocent]", "Arrived at 05:30, after the death."), v("[E-00 / Statement of Name / Post by Name (HH:MM)]", "E-03")]], [2600, 4400, 2360]),

    H(HeadingLevel.HEADING_2, "4. Evidence Not Connected to the Crime"),
    B(v("[E-00] — [why it is not connected]", "E-02 — The drawer is always left open at night; the money was taken from the safe box under it.")),

    H(HeadingLevel.HEADING_2, "5. Reconstruction of Events"),
    table(["Seq.", "Time", "Event", "Established By"], [
      ["1", v("[HH:MM]", "04:25"), v("[What happened]", "Rami Qadri parks in the alley"), v("[ONE proof]", "E-03")],
      ["2", v("[HH:MM]", "04:30"), v("[What happened]", "Rami Qadri strikes Saeed Qadri with the rolling pin"), v("[ONE proof]", "E-01")],
      ["3", v("[HH:MM]", "04:40"), v("[What happened]", "Rami Qadri leaves through the back door"), v("[ONE proof]", "E-04")],
    ], [800, 1100, 5260, 2200]),

    H(HeadingLevel.HEADING_2, "6. Evidence Supporting the Charges"),
    H(HeadingLevel.HEADING_3, "Principal Evidence"),
    B(v("[E-00] — [why it proves the charge]", "E-03 — The camera shows his car in the alley at 04:25.")),
    B(v("[E-00 and E-00] — [why]", "E-04 and E-05 — The flour footprints match his shoes.")),
    H(HeadingLevel.HEADING_3, "Corroborating Evidence"),
    B(v("[E-00 / Statement of Name / Post by Name (HH:MM)] — [why it helps]", "Post by Rami Qadri (00:05) — He said he was going to sleep early.")),
    ...(v("", "x") ? [B("E-06 — The diary of Saeed Qadri shows that Rami Qadri asked him for money again the day before.")] : []),

    H(HeadingLevel.HEADING_2, "7. Established Relationships"),
    B(v("[Full Name] [verb] [Full Name or object] ([E-00])", "Rami Qadri killed Saeed Qadri (E-01).")),

    // section 8: SECRET, for the interviews. One "Character: Full Name" per person
    H(HeadingLevel.HEADING_2, "8. Character Sheets"),
    ...sheet(v("Character: [Full Name]", "Character: Rami Qadri"), [
      ["Personality", v("[Who this person is and how they behave under pressure]", "Proud and careful. Ashamed of his debts, and gets defensive when money is mentioned.")],
      ["Speaking Style", v("[How this person talks]", "Short, polite answers. Answers a question with a question when he is nervous.")],
      ["Voice", v("[A voice name from the Writing Rules — or —]", "Charon")],
      ["Skin Tone", v("[#RRGGBB — or —]", "#C68642")],
      ["Hair Style", v("[short / long / bald — or —]", "short")],
      ["Hair Color", v("[#RRGGBB — or —]", "#2B1B10")],
      ["Facial Hair", v("[none / beard / mustache — or —]", "beard")],
      ["Headwear", v("[none / hijab — or —]", "none")],
      ["Headwear Color", v("[#RRGGBB — or —]", "—")],
      ["Glasses", v("[Yes / No — or —]", "No")],
      ["Shirt Color", v("[#RRGGBB — or —]", "#1F3A5F")],
    ], [
      [v("[What this person says when asked]", "I was at home in Rafidia, asleep, from midnight until morning."), "Free", v("[True / Lie]", "Lie"), "—"],
      [v("[What this person admits only when shown one proof]", "I parked in the alley behind the bakery at 04:25."), "When Confronted", v("[True / Lie]", "True"), v("[ONE of: E-00 / Post by Full Name (HH:MM)]", "E-03")],
      ...v([], [["I had already asked my father for money the day before, and he refused.", "When Confronted", "True", "E-06"]]),
      [v("[What this person knows and never admits]", "I struck my father with the rolling pin."), "Never", v("[True / Lie]", "True"), "—"],
    ]),
    ...v([], sheet("Character: Hatem Saleh", [
      ["Personality", "Honest and shy. Afraid of losing his job, and still shocked by what he saw."],
      ["Speaking Style", "Simple words, a little fast. Repeats himself when he is nervous."],
      ["Voice", "Puck"],
    ], [
      ["I came at 05:30, as every day, and found Mr. Saeed on the floor.", "Free", "True", "—"],
      ["Rami and his father argued about money in the shop many times.", "Free", "True", "—"],
    ])),
  ];
}

/* ---------------- the rules guide ---------------- */
function guide() {
  const R = (n, title, text) => [new Paragraph({ spacing: { before: 160, after: 60 }, children: [new TextRun({ text: `${n}. ${title}`, bold: true, font: FONT, size: 24 })] }), P(text)];
  return [
    BOLD("QADIYA — HOW TO WRITE A CASE FILE", 32),
    P("Start from QADIYA_Case_Template.docx. Replace every blue [placeholder]. Keep every heading and every column title as it is. Look at QADIYA_Case_Example.docx to see a complete case."),
    H(HeadingLevel.HEADING_2, "The 9 rules (a file that breaks one is rejected, with a message)"),
    ...R(1, "Cover", "Case Number, Title, Victim and Date of Incident must be filled in."),
    ...R(2, "Three parts, in order", "PART A = what players see at the start. PART B = documents unlocked during the game. PART C = the solution; players never see it. Never put the solution in Part A or B."),
    ...R(3, "People", "Every person has a full name (first and last) and a status: Victim, Person of Interest, or Witness. Write the name the same way everywhere."),
    ...R(4, "Exhibits", "Every exhibit has its own code (E-01, E-02 …) and a type: Object, Video, Image, Digital or Document. A code is never used twice. New exhibits in Part B go in a table inside that document."),
    ...R(5, "Statements", "Each statement starts with the title \"Statement of: Full Name\". Questions start with \"Q:\" and answers with \"A:\"."),
    ...R(6, "Final report (Part C)", "These four sections are required: Summary of Findings, Persons Charged, Reconstruction of Events, Evidence Supporting the Charges. Persons Eliminated, Evidence Not Connected and Established Relationships are optional but make scoring better."),
    ...R(7, "Proofs must exist", "Every proof in Part C (E-03, \"Statement of Hatem Saleh\", \"Post by Rami Qadri (00:05)\") must be something that exists in Part A or B. Each event of the Reconstruction has exactly ONE proof."),
    ...R(8, "Things the player opens", "A laptop, a USB stick, a phone, a diary, a letter or a CCTV system can hold other exhibits. Register the holder as an exhibit (E-06 Pocket diary), then write its code in the \"Found In\" column of every exhibit inside it (E-07 Diary page → Found In: E-06). Leave \"—\" for everything else. Inside a CCTV system: videos only. Inside a diary or a letter: images or documents only. Only one level: a file inside a USB inside a laptop is not allowed."),
    ...R(9, "Character sheets (Part C, section 8)", "For the interviews: who a character is and what they know. Players never see this section, so it must stay in Part C. The whole section is optional: delete it, or write a sheet only for some people. Every sheet starts with the title \"Character: Full Name\" (the full name, as in Persons Involved; one sheet per person), then its two tables, and nothing else. See \"How to fill a character sheet\" below."),
    H(HeadingLevel.HEADING_2, "How to fill a character sheet"),
    B("Personality and Speaking Style: free text. Voice and the look (Skin Tone … Shirt Color): optional, write — to leave one out. Colours are #RRGGBB. Nothing is ever guessed from a name."),
    B("Voice — female: " + VOICES.female.join(", ") + ". Male: " + VOICES.male.join(", ") + ". Another name is refused. With no voice, the default voice is used (a warning)."),
    B("Disclosure: Free = says it when asked. When Confronted = admits it only when shown one proof. Never = knows it, never admits it."),
    B("True / Lie: always written, only True or Lie. A lie is something the character says that is not true."),
    B("Revealed By: only for When Confronted, and then exactly ONE thing that exists in Part A or B: an exhibit (E-03) or a post (Post by Rami Qadri (00:05), or POST-01). A statement cannot be used. If the person wrote several posts, write the time. For Free and Never write —."),
    B("A reference or a name that does not exist, or could mean two things, is an error: the importer never chooses for you."),
    H(HeadingLevel.HEADING_2, "Good to know"),
    B("How importance is decided: Principal Evidence = critical clue, Corroborating Evidence = supporting clue, Evidence Not Connected = red herring. You never write \"critical\" yourself."),
    B("Optional documents (scene report, social media, Part B documents): delete the ones you do not need, or copy one to add more. Keep the numbering A1, A2 … B1, B2."),
    B("Photos: write [PHOTOGRAPH] then the file name you will upload (scene_bakery_floor.jpg, E-03.mp4). The images themselves are uploaded later in the admin panel."),
    B("Times: 24-hour HH:MM is safest (04:30). Dates: October 20, 2026."),
    B("Game rules (who unlocks what, lab comparisons, image crops) are NOT written in this file. They are set in the admin panel after the import. The character sheets can also be written or changed there, on the Characters page."),
    H(HeadingLevel.HEADING_2, "Image and video file names"),
    P("After saving the case, the admin can drop all the files at once. Each file goes to the right place by its name:"),
    B("cover.jpg — the case cover in the Cases Hub (optional)."),
    B("P-02.jpg — the photo of person P-02 (optional)."),
    B("E-03.jpg / E-03.png / E-03.mp4 — the file of exhibit E-03 (required for exhibits of type Image or Video)."),
    B("scene_bakery_floor.jpg — the crime scene photo, the same name as its [PHOTOGRAPH] line (required)."),
    B("post_01.jpg — the photo of the first social media post, post_02.jpg the second … (optional)."),
    B("Images: JPG, PNG or WebP, up to 15 MB. Videos: MP4 (H.264), up to 200 MB. A file with another name can still be placed by hand."),
    H(HeadingLevel.HEADING_2, "Before you upload — checklist"),
    B("No blue [placeholder] is left."),
    B("Every name in Part C is written exactly as in Persons Involved."),
    B("Every E-code in Part C exists in an exhibit table."),
    B("Every code in a \"Found In\" column is a laptop, USB, phone, diary, letter or CCTV system registered as an exhibit."),
    B("Every event in the Reconstruction has a time and one proof."),
    B("Every fact in a character sheet says True or Lie, and every When Confronted fact names one proof."),
  ];
}

(async () => {
  const keep = (ph) => ph;
  const fill = (_ph, ex) => ex;
  // the template: placeholders inside the same structure (headings that hold a value use the placeholder)
  const tmpl = caseFile((ph, ex) => (ex === undefined ? ph : keep(ph)));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const only = process.argv[2];
  const docs = only ?? path.join(root, "docs");
  const write = (name, buffer, dirs) => dirs.forEach((d) => fs.writeFileSync(path.join(d, name), buffer));
  const both = only ? [only] : [docs, path.join(root, "tests/importer/template")];
  write("QADIYA_Case_Template.docx", await Packer.toBuffer(doc(tmpl)), both);
  write("QADIYA_Case_Example.docx", await Packer.toBuffer(doc(caseFile(fill))), both);
  write("QADIYA_Case_Writing_Rules.docx", await Packer.toBuffer(doc(guide())), [docs]);
  console.log("done");
})();
