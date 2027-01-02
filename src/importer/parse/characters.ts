import type { Block } from "../read-docx.js";
import { CHARACTER_TITLE, type CharacterSheetsSection, type SplitIssue } from "../split.js";
import { normLabel } from "../util/fields.js";
import { codesIn, normCode } from "../util/codes.js";
import { NameResolver, normName, type KnownPerson } from "../util/names.js";
import type { CharacterSheet, RejectedCharacter, RevealRef } from "../schema.js";

/* =====================================================================
   PARSER — PART C, section 8: the CHARACTER SHEETS (for the interviews)

     ### Character: Rami Qadri
     | Field | Details |                 Personality, Speaking Style, Voice and the 3D look (all optional)
     | Fact | Disclosure | True / Lie | Revealed By |
          Free            says it when asked                       Revealed By: —
          When Confronted admits it when confronted with ONE thing Revealed By: E-03 / Post by X (00:05) / …
          Never           knows it, never admits it                Revealed By: —

   SECRET: never sent to a player. Nothing is guessed: a missing or unclear value is an error, a name or a
   reference that could mean two things is refused (never "the first one"), and what has an error is never
   accepted nor lost: it goes to `rejected` with its text and its reasons. Voice and look are kept as written; the import service checks them (this folder has no database
   and no interview code).
   ===================================================================== */

export interface KnownForCharacters {
  people: KnownPerson[];
  evidence: Set<string>;
  posts: { key: string; author: string; posted_at: string | null }[];
  clues: Set<string>;                       // clue candidates + containers (DEV-LAPTOP-01)
  renamedClues?: Map<string, string>;       // CL-E05 → DEV-LAPTOP-01: the same clue under its container code
}

type Fail = { code: string; message: string };
type Result<T> = { ok: T } | { fail: Fail };
const fail = (code: string, message: string) => ({ fail: { code, message } });

const clean = (s: string | undefined) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return /^[—–-]*$/.test(t) ? "" : t;        // "—" = nothing
};

// ---------- who ----------
/** One person, or none: an exact full name, a spelling the file itself uses for them, or "R. Qadri" when only one fits. */
export function onePerson(text: string, people: KnownPerson[]): Result<string> {
  const name = normName(text).join(" ");
  if (!name) return fail("UNKNOWN", "no name is written");
  const hits = people.filter((p) => [p.name, ...p.aliases].some((n) => normName(n).join(" ") === name));
  if (hits.length === 1) return { ok: hits[0].key };
  if (hits.length > 1) return fail("AMBIGUOUS", `it could be ${hits.map((p) => `${p.name} (${p.key})`).join(" or ")}`);
  const r = new NameResolver(people).resolve(text);
  if (r.key && r.confidence >= 0.9) return { ok: r.key };
  // a first name, a surname or a misspelling: say who it may be, never choose
  const near = r.key ? people.filter((p) => p.key === r.key).map((p) => p.name) : (r as { candidates: string[] }).candidates;
  return near.length > 1 ? fail("AMBIGUOUS", `it could be ${near.join(" or ")}`)
    : fail("UNKNOWN", `it is not the full name of a person of the file${near.length ? ` (did you mean ${near[0]}?)` : ""}`);
}

// ---------- Revealed By ----------
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const CLUE_CODE = /\b(?:CL|DEV|DOC|BOOK|CCTV)-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi;
const POST_CODE = /\bPOST[-\s]?(\d{1,3})\b/gi;
const POST_BY = /\bpost\s+by\b/gi;

/** The ONE thing a "Revealed By" cell names. Stricter than the references of the solution, which take the first match. */
export function revealRefOf(text: string, known: KnownForCharacters): Result<RevealRef> {
  // how many things does it name? (codes inside a longer code are not counted twice: CL-E03 is not E-03)
  const without = text.replace(CLUE_CODE, " ").replace(POST_CODE, " ");
  const named = new Set([
    ...[...text.matchAll(CLUE_CODE)].map((m) => m[0].toUpperCase()),
    ...[...text.replace(CLUE_CODE, " ").matchAll(POST_CODE)].map((m) => `POST-${Number(m[1])}`),
    ...codesIn(without),
    ...[...without.matchAll(POST_BY)].map((_, i) => `post by ${i}`),
  ]);
  const statement = /\bstatement\b|\binterview\b|\bS\d{2,}\b/i.test(without);
  if (named.size + (statement ? 1 : 0) > 1)
    return fail("REVEAL_SEVERAL_REFS", `"${text}" names several things; write exactly one`);
  if (statement)
    return fail("REVEAL_STATEMENT", `"${text}" is a statement; a character is confronted with an exhibit, a post or a clue`);

  const ref = text.replace(/\s+[—–]\s+.*$/, "").replace(/[.;,]\s*$/, "").trim();      // "E-03 — the camera" → "E-03"
  const unknown = (why: string) => fail("UNKNOWN_REVEAL_REF", `"${text}" ${why}`);

  if (new RegExp(`^(?:${CLUE_CODE.source})$`, "i").test(ref)) {
    const code = known.renamedClues?.get(ref.toUpperCase()) ?? ref.toUpperCase();
    return known.clues.has(code) ? { ok: { kind: "clue", key: code } }
      : unknown("is not a clue of this file (write the exhibit code, e.g. E-03)");
  }
  const post = new RegExp(`^${POST_CODE.source}$`, "i").exec(ref);
  if (post) {
    const key = `POST-${String(Number(post[1])).padStart(2, "0")}`;
    return known.posts.some((p) => p.key === key) ? { ok: { kind: "post", key } } : unknown("does not exist");
  }
  const by = /^post\s+by\s*:?\s*([^()]+?)\s*(?:\(([^()]*)\))?$/i.exec(ref);
  if (by) {
    const who = onePerson(by[1], known.people);
    if ("fail" in who) return who.fail.code === "AMBIGUOUS" ? fail("AMBIGUOUS_REVEAL_REF", `"${text}": ${who.fail.message}`) : unknown(`names nobody: ${who.fail.message}`);
    let posts = known.posts.filter((p) => p.author === who.ok);
    if (by[2] !== undefined) {
      const at = postTime(by[2]);
      if (!at) return unknown("has a time that cannot be read (write HH:MM, or Month Day)");
      posts = posts.filter((p) => p.posted_at !== null && at(p.posted_at));          // a wrong time matches no post
    }
    if (posts.length === 1) return { ok: { kind: "post", key: posts[0].key } };
    return posts.length ? fail("AMBIGUOUS_REVEAL_REF", `"${text}" could be ${posts.map((p) => p.key).join(" or ")}; write its date and time, or its code`)
      : unknown("matches no post");
  }
  const code = normCode(ref);
  if (code && codesIn(ref.toUpperCase()).length === 1 && /^(?:e[\s-]*\d{1,3}|exhibit\s+(?:no\.?\s*)?#?\s?\d{1,3}|exh\.\s*\d{1,3})$/i.test(ref))
    return known.evidence.has(code) ? { ok: { kind: "evidence", key: code } } : unknown("does not exist");
  return unknown("cannot be read: write one exhibit (E-03), one post (Post by Full Name (HH:MM)) or one clue code");
}

// "00:05", "October 20", "October 20, 2026, 00:05" → does a post's time match EVERYTHING that is written?
function postTime(text: string): ((iso: string) => boolean) | null {
  const time = /\b(\d{1,2}):(\d{2})\b/.exec(text);
  const day = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2})\\b`, "i").exec(text);
  const year = /\b(\d{4})\b/.exec(text);
  if (!time && !day) return null;
  return (iso) =>
    (!time || iso.slice(11, 16) === `${time[1].padStart(2, "0")}:${time[2]}`) &&
    (!day || (Number(iso.slice(5, 7)) === MONTHS.indexOf(day[1].toLowerCase()) + 1 && Number(iso.slice(8, 10)) === Number(day[2]))) &&
    (!year || iso.slice(0, 4) === year[1]);
}

// ---------- the two tables ----------
const TEXT_FIELDS: Record<string, "personality" | "speaking_style" | "voice_name"> = {
  "personality": "personality", "speaking style": "speaking_style", "voice": "voice_name",
};
const LOOK_FIELDS: Record<string, string> = {          // label → key of the 3D look (Character3D)
  "skin tone": "skin_tone", "hair style": "hair_style", "hair color": "hair_color", "hair colour": "hair_color",
  "facial hair": "facial_hair", "headwear": "headwear", "headwear color": "headwear_color", "headwear colour": "headwear_color",
  "glasses": "glasses", "shirt color": "shirt_color", "shirt colour": "shirt_color",
  "trousers color": "trousers_color", "trousers colour": "trousers_color", "character": "base_id", "sex": "sex", "build": "build",
  "face width": "face_width", "jaw length": "jaw_length", "nose size": "nose_size", "height": "height",
};
const NUMBERS = new Set(["face_width", "jaw_length", "nose_size", "height"]);
/** as written, but for what is clearly yes / no or a number ("178 cm"); the import service checks the rest */
function lookValue(key: string, value: string): string | boolean | number {
  if (key === "glasses" && /^(yes|no)$/i.test(value)) return /^yes$/i.test(value);
  const n = NUMBERS.has(key) ? /^([+-]?\d+(?:\.\d+)?)(?:\s*cm)?$/i.exec(value) : null;
  return n ? Number(n[1]) : value.toLowerCase();
}
const DISCLOSURE: Record<string, "free" | "on_confront" | "never"> = { "free": "free", "when confronted": "on_confront", "never": "never" };
const TRUTH: Record<string, boolean> = { "true": true, "lie": false };       // nothing else: "False" could mean two things
const COLUMNS = { fact: "Fact", disclosure: "Disclosure", truth: "True / Lie", by: "Revealed By" } as const;
const columnName = (s: string) => normLabel(s).replace(/\s*\/\s*/g, " / ");
const isFactsTable = (b: Block & { kind: "table" }) => {
  const head = (b.rows[0] ?? []).map(columnName);
  return head.length > 2 || head.includes("fact") || head.includes("disclosure");
};

type Reason = RejectedCharacter["reasons"][number];
type Inner = Exclude<RejectedCharacter, { kind: "sheet" }>;          // a rejected fact, field or block
type SheetContent = Omit<CharacterSheet, "person" | "source">;

// what was written, as plain text: the admin sees all of it before correcting or removing an item
const written = (blocks: Block[]) => blocks.map((b) => (b.kind === "table"
  ? b.rows.map((r) => r.map((c) => c.trim()).join(" | ")).join("\n") : b.text.trim())).filter(Boolean).join("\n");
const sheetText = (title: string, blocks: Block[]) => [title, written(blocks)].filter(Boolean).join("\n");

/** characters = what is clear and complete; rejected = everything with an error, with its text and its reasons;
    issues = warnings only. */
export function parseCharacters(sections: CharacterSheetsSection[], known: KnownForCharacters, misplaced: CharacterSheetsSection[] = []):
    { characters: CharacterSheet[]; rejected: RejectedCharacter[]; issues: SplitIssue[] } {
  const characters: CharacterSheet[] = [];
  const rejected: RejectedCharacter[] = [];
  const issues: SplitIssue[] = [];
  const ignored = (message: string, location: string, original: string) => issues.push({ level: "warning", code: "CHARACTER_TEXT_IGNORED", message, location, original });

  for (const s of misplaced)
    rejected.push({ kind: "block", person: null, removed: false, source: s.location, title: "Character Sheets outside Part C",
      original: [s.location, written(s.intro), ...s.sheets.map((q) => sheetText(q.title, q.blocks))].filter(Boolean).join("\n"),
      reasons: [{ code: "CHARACTER_SHEETS_OUTSIDE_PART_C",
        message: "The Character Sheets are secret: they must be section 8 of Part C (Final Investigation Report)." }] });

  for (const section of sections) {
    if (section.intro.some((b) => b.kind === "table"))
      rejectSheet("", section.intro, section.location, sheetText("", section.intro),
        { code: "CHARACTER_WITHOUT_NAME", message: "A table is written before the first title \"Character: Full Name\"." });
    else for (const b of section.intro)
      if (b.kind !== "table" && b.text.trim()) ignored(`"${b.text.slice(0, 60)}" is not part of a character sheet; it was not saved.`, section.location, b.text);

    for (const sub of section.sheets) {
      const where = `${section.location} > ${sub.title}`;
      const text = sheetText(sub.title, sub.blocks);
      const title = CHARACTER_TITLE.exec(sub.title.trim());
      if (!title) {
        rejectSheet(sub.title, sub.blocks, where, text, { code: "CHARACTER_WITHOUT_NAME",
          message: `"${sub.title}" is not a character: every sheet starts with the title "Character: Full Name", and has no inner titles.` });
        continue;
      }
      const who = onePerson(title[1], known.people);
      if ("fail" in who) {
        rejectSheet(title[1], sub.blocks, where, text, { code: who.fail.code === "AMBIGUOUS" ? "AMBIGUOUS_CHARACTER" : "UNKNOWN_CHARACTER",
          message: `The character "${title[1]}" is not clear: ${who.fail.message}.` });
        continue;
      }
      if (characters.some((c) => c.person === who.ok)) {
        rejectSheet(title[1], sub.blocks, where, text, { code: "DUPLICATE_CHARACTER", message: `${title[1]} has two character sheets; write one.` });
        continue;
      }
      const { sheet, inner } = readSheet(who.ok, sub.blocks, where);
      characters.push({ person: who.ok, ...sheet, source: where });
      rejected.push(...inner);
    }
  }
  return { characters, rejected, issues };

  // a sheet that belongs to nobody yet is still read, so it is whole again once the admin chooses the person
  function rejectSheet(name: string, blocks: Block[], where: string, original: string, reason: Reason) {
    const { sheet, inner } = readSheet(null, blocks, where);
    rejected.push({ kind: "sheet", name: name.trim(), sheet, inner, source: where, original: original || where, reasons: [reason], removed: false });
  }

  function readSheet(person: string | null, blocks: Block[], where: string): { sheet: SheetContent; inner: Inner[] } {
    const sheet: SheetContent = { personality: null, speaking_style: null, voice_name: null, appearance: null, facts: [] };
    const inner: Inner[] = [];
    const seen = new Set<string>();
    const look: Record<string, string | boolean | number> = {};
    for (const b of blocks) {
      if (b.kind !== "table") {
        if (b.text.trim()) ignored(`"${b.text.slice(0, 60)}" is outside the tables of the sheet; it was not saved.`, where, b.text);
        continue;
      }
      if (isFactsTable(b)) { readFacts(sheet, inner, person, b.rows, where); continue; }
      for (const row of b.rows) {
        const label = normLabel(row[0] ?? "");
        const value = clean(row[1]);
        if (!label && !value) continue;
        if (label === "field" && normLabel(value) === "details") continue;
        const refuse = (code: string, message: string) => inner.push({ kind: "field", person, removed: false, source: where,
          label: (row[0] ?? "").trim(), value: (row[1] ?? "").trim(), original: `${(row[0] ?? "").trim()}: ${(row[1] ?? "").trim()}`, reasons: [{ code, message }] });
        const text = TEXT_FIELDS[label], lookKey = LOOK_FIELDS[label];
        if (!text && !lookKey) {
          refuse("UNKNOWN_CHARACTER_FIELD", `"${row[0] ?? ""}" is not a field of a character sheet. Use: Personality, Speaking Style, Voice, Skin Tone, Hair Style, Hair Color, Facial Hair, Headwear, Headwear Color, Glasses, Shirt Color, Trousers Color, Character, Sex, Build, Face Width, Jaw Length, Nose Size, Height.`);
          continue;
        }
        const key = text ?? lookKey;
        if (seen.has(key)) { refuse("DUPLICATE_CHARACTER_FIELD", `"${row[0]}" is written twice.`); continue; }
        seen.add(key);
        if (!value) continue;
        if (text) sheet[text] = (row[1] ?? "").trim();
        else look[lookKey] = lookValue(lookKey, value);
      }
    }
    if (Object.keys(look).length) sheet.appearance = look;
    return { sheet, inner };
  }

  function readFacts(sheet: SheetContent, inner: Inner[], person: string | null, rows: string[][], where: string) {
    const head = (rows[0] ?? []).map(columnName);
    const col = Object.fromEntries(Object.entries(COLUMNS).map(([k, name]) => [k, head.indexOf(columnName(name))])) as Record<keyof typeof COLUMNS, number>;
    const missing = Object.entries(COLUMNS).filter(([k]) => col[k as keyof typeof COLUMNS] < 0).map(([, name]) => name);
    const noHead = missing.length === Object.keys(COLUMNS).length;       // the table has no title row: its first row is a fact too
    const columnsError = missing.length
      ? { code: "BAD_FACTS_TABLE", message: `The table of facts has no column ${missing.map((m) => `"${m}"`).join(", ")}. Its columns are: ${Object.values(COLUMNS).join(" | ")}.` } : null;
    const body = (noHead ? rows : rows.slice(1)).filter((row) => row.some((c) => clean(c)));
    if (columnsError && !body.length) {
      inner.push({ kind: "block", person, removed: false, source: where, title: "Table of facts", original: written([{ kind: "table", index: 0, rows }]) || "(an empty table)", reasons: [columnsError] });
      return;
    }
    const used = new Set(Object.values(col));
    body.forEach((row, n) => {
      const cell = (k: keyof typeof COLUMNS) => (col[k] < 0 ? "" : row[col[k]]);
      const original = row.map((c, i) => `${noHead ? `Column ${i + 1}` : (rows[0][i] ?? "").trim() || `Column ${i + 1}`}: ${c.trim() || "—"}`).join("\n");
      const fact = clean(cell("fact")) ? cell("fact").trim() : "";
      const label = fact ? `"${fact.length > 60 ? fact.slice(0, 57) + "…" : fact}"` : `row ${n + 1}`;
      const reasons: Reason[] = [];
      const err = (code: string, message: string) => { reasons.push({ code, message: `Fact ${label}: ${message}.` }); };
      const has = (k: keyof typeof COLUMNS) => col[k] >= 0;             // a missing column is one error, not one per value
      if (columnsError) reasons.push(columnsError);

      if (!fact && has("fact")) err("FACT_WITHOUT_TEXT", "the fact is not written");
      const d = clean(cell("disclosure"));
      let disclosure = Object.hasOwn(DISCLOSURE, d.toLowerCase()) ? DISCLOSURE[d.toLowerCase()] : null;
      if (!disclosure && has("disclosure")) err("BAD_DISCLOSURE", `${d ? `"${d}" is not a disclosure` : "the disclosure is missing"}; write Free, When Confronted or Never`);
      const t = clean(cell("truth"));
      const truthful = Object.hasOwn(TRUTH, t.toLowerCase()) ? TRUTH[t.toLowerCase()] : null;
      if (truthful === null && has("truth")) err("BAD_TRUTH", `${t ? `"${t}" is not accepted` : "True or Lie is missing"}; write True or Lie`);

      const by = clean(cell("by"));
      let revealed_by: RevealRef | null = null;
      if (disclosure === "on_confront" && !by) { if (has("by")) err("REVEAL_MISSING", "a fact told When Confronted needs what reveals it in \"Revealed By\""); }
      else if (disclosure !== "on_confront" && disclosure && by) {
        err("REVEAL_NOT_ALLOWED", "only a fact told When Confronted has a \"Revealed By\"; write —");
        disclosure = null;                                               // one of the two is wrong: the admin says which
      } else if (by) {
        const r = revealRefOf(by, known);
        if ("fail" in r) err(r.fail.code, r.fail.message); else revealed_by = r.ok;
      }
      if (reasons.length) inner.push({ kind: "fact", person, removed: false, source: where, original, reasons, draft: { fact, disclosure, truthful, revealed_by } });
      else {
        sheet.facts.push({ fact, disclosure: disclosure!, truthful: truthful!, revealed_by });
        const extra = row.filter((c, i) => !used.has(i) && clean(c));     // a column of the author's own, e.g. "Notes"
        if (extra.length) ignored(`Fact ${label}: "${extra.join(" | ").slice(0, 60)}" is in a column the sheet does not have; it was not saved.`, where, row.join(" | "));
      }
    });
  }
}
