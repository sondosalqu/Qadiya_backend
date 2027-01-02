import type { Block } from "../read-docx.js";
import { STATEMENT_TITLE, type DocSection, type SplitIssue, type SplitResult } from "../split.js";
import { readFields, headerFields, field, findTable, cellOf, normLabel, listRows, writtenOf } from "../util/fields.js";
import { normPersonRef } from "../util/codes.js";
import { NameResolver, type KnownPerson } from "../util/names.js";
import { parseAppearance, type Appearance } from "../util/appearance.js";

/* =====================================================================
   PARSER — people and their known relationships

   Sources, in this order:
     1. the persons register (table: Ref. | Name | Status | Age | ...,
        or a list: "Lina Saleem — Person of Interest — 41 — Teacher — Wife")
        + "Background Notes" (one subsection per person; "Stated alibi: ...")
        + "Known Relationships" (table: Person A | Person B | Relationship)
     2. statement headers (Statement Of / Person Ref. / Status / Age ...)
        → people who appear only in a statement (e.g. a witness in Part B)
     3. "Post by: X" sections with a Person Ref. → authors of posts
   Every later reference to a person goes through the NameResolver.
   ===================================================================== */

export interface PersonOut {
  key: string;
  name: string;
  aliases: string[];
  role: "victim" | "suspect" | "witness" | "related";
  status_label: string | null;
  age: number | null;
  occupation: string | null;
  relation_to_victim: string | null;
  bio: string | null;
  stated_alibi: string | null;
  appearance: Appearance | null;
  hidden: boolean;
  source: string;
  confidence: number;
}

export interface ConnectionOut {
  key: string;
  person_a: string;
  person_b: string;
  label: string;
  hidden: boolean;
  confidence: number;
}

export interface PersonsResult {
  persons: PersonOut[];
  connections: ConnectionOut[];
  resolver: NameResolver;
  issues: SplitIssue[];
}


export function roleOf(status: string | null): PersonOut["role"] {
  const s = (status ?? "").toLowerCase();
  if (/victim|deceased/.test(s)) return "victim";
  if (/suspect|person of interest|accused|poi\b/.test(s)) return "suspect";
  if (/witness/.test(s)) return "witness";
  return "related";
}

const toAge = (s: string | null) => {
  const n = s ? parseInt(s, 10) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 120 ? n : null;
};

// the reference of a document, for "source" fields
export const docRef = (d: DocSection) =>
  field(headerFields(d.head.length ? d.head : d.subsections[0]?.blocks ?? []), "Document Ref.", "Document Reference", "Ref.") ?? d.no ?? d.title;

// "... Stated alibi: at home all evening." → { bio, alibi }
function splitAlibi(text: string): { bio: string | null; alibi: string | null } {
  const m = /(?:^|\s)(?:stated|claimed)\s+alibi\s*:\s*(.+?)(?:\n|$)/i.exec(text);
  if (!m) return { bio: text.trim() || null, alibi: null };
  const bio = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
  return { bio: bio || null, alibi: m[1].trim() };
}

// a register written as lines: every line holds a status word; the other fields are found by their content
//   "Lina Saleem — Person of Interest — 41 — Teacher — Wife"   → [ref, name, status, age, occupation, relation]
const STATUS_WORD = /^(victim|deceased|suspect|person of interest|poi|accused|witness|related|relative|other)\b/i;
function personListRows(blocks: Block[]): string[][] {
  const out: string[][] = [];
  for (const { cells } of listRows(blocks, 2)) {
    const status = cells.find((c) => STATUS_WORD.test(c));
    if (!status) continue;
    const ref = cells.find((c) => normPersonRef(c)) ?? "";
    const age = cells.find((c) => /^\d{1,3}$/.test(c)) ?? "";
    const rest = cells.filter((c) => c !== status && c !== ref && c !== age);
    const [name, occupation = "", ...more] = rest;
    if (!name) continue;
    out.push([ref, name, status, age, occupation, more.join(", ")]);
  }
  return out;
}

export function parsePersons(split: SplitResult): PersonsResult {
  const issues: SplitIssue[] = [];
  const persons: PersonOut[] = [];
  const connections: ConnectionOut[] = [];
  const resolver = new NameResolver([]);
  const hidden = (d: DocSection) => d.part === "B";

  const usedKeys = () => new Set(persons.map((p) => p.key));
  const nextKey = () => {
    const nums = persons.map((p) => Number(p.key.slice(2))).filter(Number.isFinite);
    let n = Math.max(0, ...nums) + 1;
    while (usedKeys().has(`P-${String(n).padStart(2, "0")}`)) n++;
    return `P-${String(n).padStart(2, "0")}`;
  };

  // add a person, or complete the one that already exists
  function upsert(p: Omit<PersonOut, "key" | "aliases"> & { ref: string | null }, location: string, written: string): PersonOut | null {
    // one letter (or nothing) names nobody: an error of the file, at its place
    if (p.name.trim().length < 2) {
      issues.push({ level: "error", code: "NAME_TOO_SHORT", location, original: written,
        message: `"${p.name.trim()}" is not a person's name: a name needs at least 2 characters.` });
      return null;
    }
    const found = resolver.resolve(p.name);
    // a full name with a small spelling mistake ("Omer Khatib") is the same person, not a new one
    const sameName = found.key && (found.confidence >= 0.9 || (found.how === "fuzzy" && normLabel(p.name).includes(" ")));
    const existing = sameName ? persons.find((x) => x.key === found.key) : undefined;
    if (existing && found.key && found.how === "fuzzy") {
      issues.push({ level: "warning", code: "NAME_SPELLING_VARIANT",
        message: `"${p.name}" was read as ${existing.name} (${existing.key}); please check the spelling.`, location });
      if (!existing.aliases.includes(p.name)) existing.aliases.push(p.name);
    }
    if (existing) {
      if (normPersonRef(p.ref) && normPersonRef(p.ref) !== existing.key)
        issues.push({ level: "error", code: "PERSON_REF_CONFLICT",
          message: `${p.name} is ${existing.key} elsewhere but ${p.ref} here; ${existing.key} is used.`, location, original: written });
      for (const k of ["status_label", "age", "occupation", "relation_to_victim", "bio", "stated_alibi", "appearance"] as const)
        if (existing[k] === null && p[k] !== null) (existing as any)[k] = p[k];
      existing.hidden = existing.hidden && p.hidden;     // visible anywhere → visible
      return existing;
    }
    let key = normPersonRef(p.ref);            // "P1", "P-01", "p 1" → "P-01"
    if (p.ref && !key)
      issues.push({ level: "warning", code: "BAD_PERSON_REF", message: `"${p.ref}" is not a person reference like P-01; a new one was given.`, location });
    if (key && usedKeys().has(key)) {
      issues.push({ level: "error", code: "DUPLICATE_PERSON_REF",
        message: `${key} is used for two different people (${persons.find((x) => x.key === key)!.name} and ${p.name}); ${p.name} gets a new one.`, location, original: written });
      key = null;
    }
    const { ref: _ref, ...rest } = p;
    const person: PersonOut = { key: key ?? nextKey(), aliases: [], ...rest };
    persons.push(person);
    resolver.add(person as KnownPerson);
    return person;
  }

  // ---------- 1. persons register ----------
  for (const d of split.documents.filter((x) => x.kind === "persons_register")) {
    const all = [...d.head, ...d.subsections.flatMap((s) => s.blocks)];
    const t = findTable(all, {
      ref: { words: ["Ref.", "Ref", "Person Ref.", "ID", "Person ID"] },
      name: { words: ["Name", "Full Name", "Person"], required: true },
      status: { words: ["Status", "Role", "Capacity"], required: true },
      age: { words: ["Age"] },
      occupation: { words: ["Occupation", "Job", "Profession"] },
      relation: { words: ["Relation to Victim", "Relation", "Relationship to Victim", "Relationship"] },
      appearance: { words: ["Appearance", "Looks", "Physical Description", "Description of Appearance"] },
    });
    // no table: the register may be written as a list of lines
    const rows = t ? t.rows : personListRows(all);
    const col = t ? t.col : { ref: 0, name: 1, status: 2, age: 3, occupation: 4, relation: 5, appearance: -1 };
    if (!rows.length) {
      issues.push({ level: "error", code: "NO_PERSONS_TABLE", message: "The persons register has no table with Name and Status columns, and no list such as \"Name — Status — Age\".", location: d.no ?? d.title, original: writtenOf(all) });
      continue;
    }
    for (const row of rows) {
      const name = cellOf(row, col.name) ?? "";
      if (!row.some((c) => /[\p{L}\p{N}]/u.test(c))) continue;             // an empty row
      const status = cellOf(row, col.status);
      const relation = cellOf(row, col.relation);
      upsert({
        ref: cellOf(row, col.ref), name, role: roleOf(status), status_label: status,
        age: toAge(cellOf(row, col.age)), occupation: cellOf(row, col.occupation),
        relation_to_victim: relation && relation !== "—" && relation !== "-" ? relation : null,
        bio: null, stated_alibi: null, appearance: parseAppearance(cellOf(row, col.appearance)),
        hidden: hidden(d), source: docRef(d), confidence: 1,
      }, d.no ?? d.title, row.join(" | "));
    }

    // background notes: a subsection titled with a person's name
    for (const s of d.subsections) {
      const r = resolver.resolve(s.title);
      if (!r.key || r.confidence < 0.9) continue;
      const text = s.blocks.filter((b) => b.kind === "paragraph").map((b) => (b as { text: string }).text).join("\n");
      const { bio, alibi } = splitAlibi(text);
      const p = persons.find((x) => x.key === r.key)!;
      p.bio = p.bio ?? bio;
      p.stated_alibi = p.stated_alibi ?? alibi;
    }

    // known relationships
    const rel = findTable(all, {
      a: { words: ["Person A", "Person 1", "From", "Person"], required: true },
      b: { words: ["Person B", "Person 2", "To", "With"], required: true },
      label: { words: ["Relationship", "Relation", "Link", "Connection"], required: true },
    });
    for (const row of rel?.rows ?? []) {
      const [ra, rb] = [resolver.resolve(cellOf(row, rel!.col.a) ?? ""), resolver.resolve(cellOf(row, rel!.col.b) ?? "")];
      const label = cellOf(row, rel!.col.label);
      if (!ra.key || !rb.key || !label) {
        issues.push({ level: "warning", code: "UNRESOLVED_RELATIONSHIP",
          message: `Relationship "${row.join(" / ")}" names an unknown person.`, location: d.no ?? d.title, original: row.join(" | ") });
        continue;
      }
      connections.push({ key: `${ra.key}~${rb.key}`, person_a: ra.key, person_b: rb.key, label,
                         hidden: hidden(d), confidence: Math.min(ra.confidence, rb.confidence) });
    }
  }
  if (!split.documents.some((d) => d.kind === "persons_register"))
    issues.push({ level: "warning", code: "NO_PERSONS_REGISTER", message: "The file has no persons register; people were taken from statements and posts.", location: null });

  // ---------- 2. statement headers ----------
  for (const d of split.documents.filter((x) => x.kind === "statement" || x.kind === "statements")) {
    const units = d.kind === "statement" ? [{ title: d.title, blocks: [...d.head, ...d.subsections.flatMap((s) => s.blocks)] }]
                                         : d.subsections.map((s) => ({ title: s.title, blocks: s.blocks }));
    for (const u of units) {
      const f = headerFields(u.blocks);
      const name = field(f, "Statement Of", "Name", "Interviewee", "Witness Name")
        ?? STATEMENT_TITLE.exec(u.title)?.[1]?.trim() ?? null;
      if (!name) continue;
      const status = field(f, "Status", "Role");
      upsert({
        ref: field(f, "Person Ref.", "Person Ref", "Person ID"), name, role: roleOf(status), status_label: status,
        age: toAge(field(f, "Age")), occupation: field(f, "Occupation"), relation_to_victim: null,
        bio: null, stated_alibi: null, appearance: parseAppearance(field(f, "Appearance")),
        hidden: hidden(d), source: field(f, "Document Ref.") ?? docRef(d),
        confidence: 0.9,
      }, `${d.no ?? d.title} > ${u.title}`, u.title);
    }
  }

  // ---------- 3. authors of posts ----------
  for (const d of split.documents.filter((x) => x.kind === "social_review")) {
    for (const s of d.subsections) {
      const m = /^post by\s*:?\s*(.+)$/i.exec(s.title);
      if (!m) continue;
      const name = m[1].trim();
      const f = readFields(s.blocks);
      const known = resolver.resolve(name);
      if (known.key && known.confidence >= 0.9) continue;
      const relation = field(f, "Relation", "Relationship");
      const added = upsert({
        ref: field(f, "Person Ref.", "Person Ref"), name, role: "related", status_label: null,
        age: null, occupation: null, relation_to_victim: null, bio: relation, stated_alibi: null, appearance: null,
        hidden: hidden(d), source: docRef(d), confidence: field(f, "Person Ref.") ? 0.9 : 0.6,
      }, `${d.no ?? d.title} > ${s.title}`, s.title);
      if (added && !field(f, "Person Ref.", "Person Ref"))
        issues.push({ level: "warning", code: "NEW_PERSON_FROM_POST",
          message: `"${name}" appears only as the author of a post; please confirm this person.`, location: `${d.no ?? d.title} > ${s.title}` });
    }
  }

  // ---------- checks ----------
  if (!persons.some((p) => p.role === "victim"))
    issues.push({ level: "warning", code: "NO_VICTIM", message: "No person is marked as the victim.", location: null });
  for (const p of persons) if (normLabel(p.name).split(" ").length < 2)
    issues.push({ level: "warning", code: "SHORT_NAME", message: `"${p.name}" has only one name; matching may be ambiguous.`, location: p.source });

  return { persons, connections, resolver, issues };
}

// cover "Victim: Rami Haddad, 52, Gallery Director" → person key
export function resolveVictim(victimText: string | null, r: PersonsResult): string | null {
  if (victimText) {
    const name = victimText.split(/[,(]/)[0].trim();
    const res = r.resolver.resolve(name);
    if (res.key) return res.key;
    r.issues.push({ level: "warning", code: "UNKNOWN_VICTIM", message: `The victim "${name}" on the cover is not in the persons list.`, location: "Cover" });
  }
  return r.persons.find((p) => p.role === "victim")?.key ?? null;
}

export type { Block };
