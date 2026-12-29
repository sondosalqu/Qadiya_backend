import type { Block } from "../read-docx.js";
import { CHARACTER_TITLE, type CharacterSheetsSection, type SplitIssue } from "../split.js";
import { normLabel } from "../util/fields.js";
import { codesIn, normCode } from "../util/codes.js";
import { NameResolver, normName, type KnownPerson } from "../util/names.js";
import type { CharacterSheet, RevealRef } from "../schema.js";

/* =====================================================================
   PARSER — PART C, section 8: the CHARACTER SHEETS (for the interviews)

     ### Character: Rami Qadri
     | Field | Details |                 Personality, Speaking Style, Voice and the 3D look (all optional)
     | Fact | Disclosure | True / Lie | Revealed By |
          Free            says it when asked                       Revealed By: —
          When Confronted admits it when confronted with ONE thing Revealed By: E-03 / Post by X (00:05) / …
          Never           knows it, never admits it                Revealed By: —

   SECRET: never sent to a player. Nothing is guessed: a missing or unclear value is an error, a name or a
   reference that could mean two things is refused (never "the first one"), and a row with an error is not
   kept. Voice and look are kept as written; the import service checks them (this folder has no database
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
};
const DISCLOSURE: Record<string, "free" | "on_confront" | "never"> = { "free": "free", "when confronted": "on_confront", "never": "never" };
const TRUTH: Record<string, boolean> = { "true": true, "lie": false };       // nothing else: "False" could mean two things
const COLUMNS = { fact: "Fact", disclosure: "Disclosure", truth: "True / Lie", by: "Revealed By" } as const;
const columnName = (s: string) => normLabel(s).replace(/\s*\/\s*/g, " / ");
const isFactsTable = (b: Block & { kind: "table" }) => {
  const head = (b.rows[0] ?? []).map(columnName);
  return head.length > 2 || head.includes("fact") || head.includes("disclosure");
};

export function parseCharacters(sections: CharacterSheetsSection[], known: KnownForCharacters): { characters: CharacterSheet[]; issues: SplitIssue[] } {
  const characters: CharacterSheet[] = [];
  const issues: SplitIssue[] = [];
  const add = (level: "error" | "warning", code: string, message: string, location: string) => issues.push({ level, code, message, location });

  for (const section of sections) {
    for (const b of section.intro) {
      if (b.kind === "table") add("error", "CHARACTER_WITHOUT_NAME", "A table is written before the first title \"Character: Full Name\".", section.location);
      else if (b.text.trim()) add("warning", "CHARACTER_TEXT_IGNORED", `"${b.text.slice(0, 60)}" is not part of a character sheet; it was not saved.`, section.location);
    }
    for (const sub of section.sheets) {
      const where = `${section.location} > ${sub.title}`;
      const title = CHARACTER_TITLE.exec(sub.title.trim());
      if (!title) {
        add("error", "CHARACTER_WITHOUT_NAME", `"${sub.title}" is not a character: every sheet starts with the title "Character: Full Name", and has no inner titles.`, where);
        continue;
      }
      const who = onePerson(title[1], known.people);
      if ("fail" in who) {
        add("error", who.fail.code === "AMBIGUOUS" ? "AMBIGUOUS_CHARACTER" : "UNKNOWN_CHARACTER", `The character "${title[1]}" is not clear: ${who.fail.message}.`, where);
        continue;
      }
      if (characters.some((c) => c.person === who.ok)) {
        add("error", "DUPLICATE_CHARACTER", `${title[1]} has two character sheets; write one.`, where);
        continue;
      }
      characters.push(readSheet(who.ok, sub.blocks, where));
    }
  }
  return { characters, issues };

  function readSheet(person: string, blocks: Block[], where: string): CharacterSheet {
    const sheet: CharacterSheet = { person, personality: null, speaking_style: null, voice_name: null, appearance: null, facts: [], source: where };
    const seen = new Set<string>();
    const look: Record<string, string | boolean> = {};
    for (const b of blocks) {
      if (b.kind !== "table") {
        if (b.text.trim()) add("warning", "CHARACTER_TEXT_IGNORED", `"${b.text.slice(0, 60)}" is outside the tables of the sheet; it was not saved.`, where);
        continue;
      }
      if (isFactsTable(b)) { readFacts(sheet, b.rows, where); continue; }
      for (const row of b.rows) {
        const label = normLabel(row[0] ?? "");
        const value = clean(row[1]);
        if (!label || (label === "field" && normLabel(value) === "details")) continue;
        const text = TEXT_FIELDS[label], lookKey = LOOK_FIELDS[label];
        if (!text && !lookKey) {
          add("error", "UNKNOWN_CHARACTER_FIELD", `"${row[0]}" is not a field of a character sheet. Use: Personality, Speaking Style, Voice, Skin Tone, Hair Style, Hair Color, Facial Hair, Headwear, Headwear Color, Glasses, Shirt Color.`, where);
          continue;
        }
        const key = text ?? lookKey;
        if (seen.has(key)) { add("error", "DUPLICATE_CHARACTER_FIELD", `"${row[0]}" is written twice.`, where); continue; }
        seen.add(key);
        if (!value) continue;
        if (text) sheet[text] = (row[1] ?? "").trim();
        else look[lookKey] = lookKey === "glasses" && /^(yes|no)$/i.test(value) ? /^yes$/i.test(value) : value.toLowerCase();
      }
    }
    if (Object.keys(look).length) sheet.appearance = look;
    return sheet;
  }

  function readFacts(sheet: CharacterSheet, rows: string[][], where: string) {
    const head = rows[0].map(columnName);
    const col = Object.fromEntries(Object.entries(COLUMNS).map(([k, name]) => [k, head.indexOf(columnName(name))])) as Record<keyof typeof COLUMNS, number>;
    const missing = Object.entries(COLUMNS).filter(([k]) => col[k as keyof typeof COLUMNS] < 0).map(([, name]) => name);
    if (missing.length) {
      add("error", "BAD_FACTS_TABLE", `The table of facts has no column ${missing.map((m) => `"${m}"`).join(", ")}. Its columns are: ${Object.values(COLUMNS).join(" | ")}.`, where);
      return;
    }
    rows.slice(1).forEach((row, n) => {
      if (row.every((c) => !clean(c))) return;                      // an empty line of the table
      const fact = clean(row[col.fact]) ? row[col.fact].trim() : "";
      const label = fact ? `"${fact.length > 60 ? fact.slice(0, 57) + "…" : fact}"` : `row ${n + 1}`;
      const before = issues.length;
      const err = (code: string, message: string) => add("error", code, `Fact ${label}: ${message}.`, where);

      if (!fact) err("FACT_WITHOUT_TEXT", "the fact is not written");
      const d = clean(row[col.disclosure]);
      const disclosure = Object.hasOwn(DISCLOSURE, d.toLowerCase()) ? DISCLOSURE[d.toLowerCase()] : null;
      if (!disclosure) err("BAD_DISCLOSURE", `${d ? `"${d}" is not a disclosure` : "the disclosure is missing"}; write Free, When Confronted or Never`);
      const t = clean(row[col.truth]);
      const truthful = Object.hasOwn(TRUTH, t.toLowerCase()) ? TRUTH[t.toLowerCase()] : null;
      if (truthful === null) err("BAD_TRUTH", `${t ? `"${t}" is not accepted` : "True or Lie is missing"}; write True or Lie`);

      const by = clean(row[col.by]);
      let revealed_by: RevealRef | null = null;
      if (disclosure === "on_confront" && !by) err("REVEAL_MISSING", "a fact told When Confronted needs what reveals it in \"Revealed By\"");
      else if (disclosure !== "on_confront" && disclosure && by) err("REVEAL_NOT_ALLOWED", "only a fact told When Confronted has a \"Revealed By\"; write —");
      else if (by) {
        const r = revealRefOf(by, known);
        if ("fail" in r) err(r.fail.code, r.fail.message); else revealed_by = r.ok;
      }
      if (issues.length === before) sheet.facts.push({ fact, disclosure: disclosure!, truthful: truthful!, revealed_by });
    });
  }
}
