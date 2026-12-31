import { canonicalJson, digestOf, sha256 } from "../utils/canonical.js";
import { actionOf } from "./issue-policy.js";
import type { Extraction } from "./schema.js";

/* =====================================================================
   REVIEW CHANGES — what the case to be saved does not share with the Word file.

   Compares the ORIGINAL (what the reader made, signed by the server) with the case after the admin's edits.
   Both are parsed extractions; nothing the client says about its own edits is used.

     lost       the file says it, the reader could not use it (issue-policy "exclude")
     removed    it was read, and is not in the case any more
     corrected  it was refused or unclassified, and is now in the case
     changed / added

   approval = true: the admin confirms this one change, by its id, before saving. That is the rule for every
   change; only the details listed in MINOR, corrected to another text, are shown without a confirmation.
   An id is made from the change itself (what, where, before, after) and from the original, so a confirmation
   is never good for another change or another file.
   ===================================================================== */

export interface Change {
  id: string;
  kind: "lost" | "removed" | "corrected" | "changed" | "added";
  section: string;                 // "persons", "ground_truth", "characters" …
  what: string;                    // "Exhibit E-02 · Empty cash drawer"
  before: string | null;
  after: string | null;
  location: string | null;         // where in the Word file
  reasons: { code: string; message: string }[];
  path: string | null;             // where in the edited case
  approval: boolean;
}
type Draft = Omit<Change, "id">;
type Item = Record<string, any>;

// ---------- details whose correction needs no confirmation (emptying one always does) ----------
const MINOR: Record<string, string[]> = {
  case: ["case_number", "title", "case_type", "priority", "incident_location", "official_status", "file_reference"],
  summaries: ["short_description", "summary_text", "initial_brief"],
  persons: ["name", "aliases", "status_label", "age", "occupation", "relation_to_victim", "appearance"],
  connections: ["label"],
  scenes: ["title", "expected_image_file"],
  evidence: ["title", "collected_at", "collected_location", "expected_file"],
  statements: ["title", "ref", "recorded_at", "source"],
  reports: ["title", "report_type", "author", "report_date"],
  posts: ["platform", "location", "expected_image_file", "image_description"],
};
const NOT_COMPARED = new Set(["confidence"]);      // how sure the reader was: says nothing about the case

// ---------- as text for the admin ----------
const LABELS: Record<string, string> = {
  hidden: "Part B (hidden at the start)", truthful: "True / Lie", revealed_by: "Revealed by", established_by: "Established by",
  person_a: "Person A", person_b: "Person B", found_in: "Found in", interrogable: "Can be interviewed", not_connected: "Not connected",
};
const label = (field: string) => LABELS[field] ?? (field[0].toUpperCase() + field.slice(1)).replace(/_/g, " ");
const DISCLOSURE: Record<string, string> = { free: "Free", on_confront: "When Confronted", never: "Never" };
const PERSON_FIELDS = new Set(["person", "victim", "author", "person_a", "person_b", "associated_person", "from", "tagged"]);

function shower(x: Extraction) {
  const person = (k: string) => { const p = x.persons.find((q) => q.key === k); return p ? `${p.name} (${k})` : k; };
  const ref = (r: { kind: string; key: string }) => {
    if (r.kind === "person") return person(r.key);
    const e = r.kind === "evidence" ? x.evidence.find((q) => q.key === r.key) : undefined;
    return e ? `${r.key} ${e.title}` : r.key;
  };
  const show = (field: string, v: unknown): string => {
    if (v === null || v === undefined || v === "") return "—";
    if (typeof v === "string") return PERSON_FIELDS.has(field) ? person(v) : field === "disclosure" ? DISCLOSURE[v] ?? v : v;
    if (typeof v === "boolean") return field === "truthful" ? (v ? "True" : "Lie") : v ? "Yes" : "No";
    if (typeof v === "number") return String(v);
    if (Array.isArray(v)) return v.length ? v.map((i) => show(field, i)).join(typeof v[0] === "object" && !("kind" in (v[0] ?? {})) ? "\n" : ", ") : "—";
    const o = v as Item;
    if (typeof o.kind === "string" && typeof o.key === "string") return ref(o as { kind: string; key: string });
    if (o.kind === "object" && typeof o.name === "string") return o.name;
    return text(o);
  };
  // a whole item, one field per line
  const text = (o: Item): string => Object.keys(o).filter((k) => !NOT_COMPARED.has(k) && k !== "key" && k !== "source" && !(o[k] === null || o[k] === "" || (Array.isArray(o[k]) && !o[k].length)))
    .map((k) => `${label(k)}: ${show(k, o[k])}`).join("\n");
  return { person, ref, show, text };
}
type Show = ReturnType<typeof shower>;

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const empty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length);

// ---------- main ----------
export function compareCases(original: Extraction, edited: Extraction): { changes: Change[]; fingerprint: string } {
  const out: Draft[] = [];
  const was = shower(original), now = shower(edited);
  const push = (d: Partial<Draft> & Pick<Draft, "kind" | "section" | "what">) =>
    out.push({ before: null, after: null, location: null, reasons: [], path: null, approval: true, ...d });

  // ---------- one record, field by field ----------
  function fields(section: string, what: string, a: Item, b: Item, path: string, location: string | null) {
    for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (NOT_COMPARED.has(f) || f === "key" || same(a[f] ?? null, b[f] ?? null)) continue;
      const minor = !!MINOR[section]?.includes(f) && !(empty(b[f]) && !empty(a[f]));
      push({ kind: "changed", section, what: `${what} — ${label(f)}`, before: was.show(f, a[f]), after: now.show(f, b[f]), location, path: `${path}.${f}`, approval: !minor });
    }
  }

  // ---------- collections with a key ----------
  function keyed(section: string, a: Item[], b: Item[], name: (o: Item, s: Show) => string, taken: (o: Item) => boolean = () => false) {
    const ids = (list: Item[]) => { const n = new Map<string, number>(); return list.map((o) => { const c = (n.get(o.key) ?? 0) + 1; n.set(o.key, c); return c === 1 ? o.key as string : `${o.key}#${c}`; }); };
    const ia = ids(a), ib = ids(b);
    a.forEach((o, i) => {
      const j = ib.indexOf(ia[i]);
      const place = typeof o.source === "string" ? o.source : null;
      if (j < 0) push({ kind: "removed", section, what: name(o, was), before: was.text(o), location: place });
      else fields(section, name(o, was), o, b[j], `${section}.${j}`, place);
    });
    b.forEach((o, j) => { if (!ia.includes(ib[j]) && !taken(o)) push({ kind: "added", section, what: name(o, now), after: now.text(o), path: `${section}.${j}` }); });
    const common = (own: string[], other: string[]) => own.filter((k) => other.includes(k));
    if (!same(common(ia, ib), common(ib, ia)))
      push({ kind: "changed", section, what: `Order of the ${section.replace(/_/g, " ")}`, before: common(ia, ib).join(", "), after: common(ib, ia).join(", "), path: section, approval: false });
  }

  // ---------- lists without a key: equal items first, then items about the same thing, then what is left ----------
  function list(section: string, path: string, title: string, a: Item[], b: Item[], id: (o: Item) => string | null, opts: { taken?: (o: Item) => boolean; order?: boolean } = {}) {
    const strip = (o: Item) => Object.fromEntries(Object.entries(o).filter(([k]) => !NOT_COMPARED.has(k)));
    const pair = new Map<number, number>(), used = new Set<number>();
    const match = (eq: (x: Item, y: Item) => boolean) => a.forEach((o, i) => {
      if (pair.has(i)) return;
      const j = b.findIndex((p, k) => !used.has(k) && eq(o, p));
      if (j >= 0) { pair.set(i, j); used.add(j); }
    });
    match((x, y) => same(strip(x), strip(y)));
    match((x, y) => id(x) !== null && id(x) === id(y));
    a.forEach((o, i) => {
      const j = pair.get(i);
      if (j === undefined) push({ kind: "removed", section, what: title, before: was.text(o) });
      else if (!same(strip(o), strip(b[j]))) push({ kind: "changed", section, what: title, before: was.text(o), after: now.text(b[j]), path: `${path}.${j}` });
    });
    b.forEach((o, j) => { if (!used.has(j) && !opts.taken?.(o)) push({ kind: "added", section, what: title, after: now.text(o), path: `${path}.${j}` }); });
    if (opts.order) {
      const js = [...pair.entries()].sort((p, q) => p[0] - q[0]).map(([, j]) => j);
      if (js.some((j, n) => n > 0 && j < js[n - 1]))
        push({ kind: "changed", section, what: `${title}: order`, before: a.map((o) => was.text(o)).join("\n\n"), after: b.map((o) => now.text(o)).join("\n\n"), path });
    }
  }

  // ---------- 1. what the reader could not use (always from the original) ----------
  const lost = new Map<string, Draft>();
  for (const i of original.issues) {
    if (actionOf(i) !== "exclude") continue;
    const text = i.original ?? i.message;
    const k = canonicalJson([i.location, text]);
    const known = lost.get(k);
    if (known) { known.reasons.push({ code: i.code, message: i.message }); continue; }        // one row, several reasons
    const d: Draft = { kind: "lost", section: "file", what: i.message, before: text, after: null, location: i.location, reasons: [{ code: i.code, message: i.message }], path: null, approval: true };
    lost.set(k, d); out.push(d);
  }

  // ---------- 2. the case ----------
  fields("case", "Case", original.case, edited.case, "case", "Cover");
  fields("summaries", "Case", original.summaries, edited.summaries, "summaries", null);
  const named = (kind: string) => (o: Item) => `${kind} ${o.key} · ${o.name ?? o.title ?? ""}`;
  keyed("persons", original.persons, edited.persons, named("Person"));
  keyed("connections", original.connections, edited.connections, (o, s) => `Connection ${s.person(o.person_a)} ↔ ${s.person(o.person_b)}`);
  keyed("evidence", original.evidence, edited.evidence, named("Exhibit"));
  keyed("containers", original.containers, edited.containers, (o, s) => `Container ${o.key} (${s.ref({ kind: "evidence", key: o.evidence })})`);
  keyed("scenes", original.scenes, edited.scenes, named("Crime scene"));
  keyed("statements", original.statements, edited.statements, (o, s) => `Statement ${o.key} of ${s.person(o.person)}`);
  keyed("posts", original.posts, edited.posts, (o, s) => `Post ${o.key} by ${s.person(o.author)}`);
  list("observations", "observations", "Police observation", original.observations, edited.observations, (o) => o.description);

  // a block nobody could classify: turned into a report, or dismissed
  const converted = new Set<Item>();
  const oldReports = new Set(original.reports.map((r) => r.key));
  const left = edited.unclassified.map((u) => canonicalJson(u));
  for (const u of original.unclassified) {
    const at = left.indexOf(canonicalJson(u));
    if (at >= 0) { left.splice(at, 1); continue; }                                            // still open: the import gate refuses it
    const report = edited.reports.find((r) => !oldReports.has(r.key) && !converted.has(r) && r.content === u.text);
    if (report) converted.add(report);
    push({ kind: report ? "corrected" : "removed", section: "unclassified", what: `Unclassified document "${u.heading ?? "(no heading)"}"`, before: u.text, location: u.location,
           after: report ? `Report ${report.key} · ${report.title}${report.hidden ? " (Part B)" : ""}` : null, path: report ? `reports.${edited.reports.indexOf(report)}` : null });
  }
  keyed("reports", original.reports, edited.reports, named("Report"), (o) => converted.has(o));

  // ---------- 3. the solution ----------
  const g = original.ground_truth, h = edited.ground_truth;
  if (g && h) {
    fields("ground_truth", "Solution", { narrative: g.narrative }, { narrative: h.narrative }, "ground_truth", null);
    const part = (name: keyof typeof g & keyof typeof h, title: string, id: (o: Item) => string | null, order = false) =>
      list("ground_truth", `ground_truth.${name}`, `Solution: ${title}`, g[name] as Item[], h[name] as Item[], id, { order });
    part("culprits", "charged person", (o) => o.person);
    part("eliminated", "eliminated person", (o) => o.person);
    part("timeline", "timeline event", (o) => String(o.seq), true);                            // the order gives the dates after midnight
    part("not_connected", "evidence not connected to the crime", (o) => o.text);
    part("principal_evidence", "principal evidence", (o) => o.explanation);
    part("corroborating_evidence", "corroborating evidence", (o) => o.explanation);
    part("relationships", "relationship", (o) => `${o.from}|${o.to.key ?? o.to.name}`);
  } else if (g || h) {
    push({ kind: g ? "removed" : "added", section: "ground_truth", what: "The whole solution (Part C)", before: g && was.text(g), after: h && now.text(h), path: h ? "ground_truth" : null });
  }
  keyed("clue_candidates", original.clue_candidates, edited.clue_candidates, named("Clue"));

  // ---------- 4. the character sheets ----------
  characters();

  function characters() {
    const claimed = new Set<Item>();                  // facts and sheets that are the correction of a refused item
    const oldSheet = (person: string | null) => original.characters.find((c) => c.person === person);
    type Rejected = Extraction["characters_rejected"][number];
    type Flat = { item: Rejected; removed: boolean; parent: Rejected | null };
    const flat = (l: Rejected[]): Flat[] => l.flatMap((r) => [{ item: r, removed: r.removed, parent: null },
      ...(r.kind === "sheet" ? r.inner.map((n) => ({ item: n as Rejected, removed: r.removed || n.removed, parent: r })) : [])]);
    // what the file said about it; its person, its place in the list and "removed" are the admin's
    const idOf = (r: Rejected) => canonicalJson([r.kind, r.source, r.original, r.reasons]);
    const left = flat(edited.characters_rejected);
    const gone = new Set<Rejected>();
    for (const { item, parent } of flat(original.characters_rejected)) {
      if (parent && gone.has(parent)) continue;       // the text of the whole sheet is listed already
      const at = left.findIndex((r) => idOf(r.item) === idOf(item));
      const kept = at >= 0 ? left.splice(at, 1)[0] : null;
      if (kept && !kept.removed) continue;            // still open: the import gate refuses it
      const fix = kept ? null : correctionOf(item);
      if (item.kind === "sheet" && !fix) gone.add(item);
      push({ kind: fix ? "corrected" : "removed", section: "characters", what: `Character sheets: ${KIND[item.kind]}`, before: item.original, after: fix?.text ?? null,
             location: item.source, reasons: item.reasons, path: fix?.path ?? null });
    }

    function correctionOf(item: Rejected): { text: string; path: string } | null {
      if (item.kind === "sheet") {
        const i = edited.characters.findIndex((c) => c.source === item.source && !oldSheet(c.person) && !claimed.has(c));
        if (i < 0) return null;
        claimed.add(edited.characters[i]);
        // the facts of the refused sheet came with it; what was added to it later is compared like the rest
        return { text: `The sheet of ${now.person(edited.characters[i].person)}\n${now.text(item.sheet)}`, path: `characters.${i}` };
      }
      for (const [i, c] of edited.characters.entries()) {
        const old = oldSheet(c.person);
        if (item.kind === "fact") {
          const j = c.facts.findIndex((f) => !claimed.has(f) && f.fact.trim() === item.draft.fact.trim() && !old?.facts.some((o) => same(o, f)));
          if (item.draft.fact.trim() && j >= 0) { claimed.add(c.facts[j]); return { text: now.text(c.facts[j]), path: `characters.${i}.facts.${j}` }; }
        } else if (item.kind === "field" && (item.person === null || item.person === c.person)) {
          const values = (s: Item | undefined): Item => (s ? { personality: s.personality, speaking_style: s.speaking_style, voice_name: s.voice_name, ...(s.appearance ?? {}) } : {});
          const a = values(old), b = values(c);
          const own = item.label.trim().toLowerCase().replace("colour", "color").replace(/\s+/g, "_").replace(/^voice$/, "voice_name");
          const f = Object.keys(b).find((k) => !empty(b[k]) && !same(a[k] ?? null, b[k]) && (k === own || String(b[k]).trim().toLowerCase() === item.value.trim().toLowerCase()));
          if (f) return { text: `${label(f)}: ${now.show(f, b[f])}`, path: `characters.${i}` };
        }
      }
      return null;
    }

    for (const c of original.characters) {
      const i = edited.characters.findIndex((d) => d.person === c.person);
      const who = `Character sheet of ${was.person(c.person)}`;
      if (i < 0) { push({ kind: "removed", section: "characters", what: who, before: was.text(c), location: c.source }); continue; }
      sheet(who, c, edited.characters[i], i, c.source);
    }
    edited.characters.forEach((c, i) => {
      if (oldSheet(c.person)) return;
      const who = `Character sheet of ${now.person(c.person)}`;
      if (!claimed.has(c)) { push({ kind: "added", section: "characters", what: who, after: now.text(c), path: `characters.${i}` }); return; }
      const from = original.characters_rejected.find((r) => r.kind === "sheet" && r.source === c.source);
      if (from?.kind === "sheet") sheet(who, { ...from.sheet, source: from.source }, c, i, from.source);
    });
    function sheet(who: string, a: Item, b: Item, i: number, place: string) {
      const body = ({ facts: _f, appearance, person: _p, source: _s, ...rest }: Item) => ({ ...rest, ...Object.fromEntries(Object.entries(appearance ?? {})) });
      fields("characters", who, body(a), body(b), `characters.${i}`, place);
      list("characters", `characters.${i}.facts`, `${who}: fact`, a.facts, b.facts, (f) => f.fact, { taken: (f) => claimed.has(f) });
    }
  }

  // ---------- ids ----------
  const file = digestOf(original);
  const seen = new Map<string, number>();
  const changes = out.map((d): Change => {
    const base = digestOf([file, d.kind, d.section, d.what, d.before, d.after, d.location, d.reasons]);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { id: sha256(`${base}#${n}`).slice(0, 32), ...d };
  });
  // the exact case that was reviewed: any later edit, even one that needs no confirmation, gives another fingerprint
  const { issues: _i, suggestions: _s, ...content } = edited;
  return { changes, fingerprint: digestOf([file, content, changes.map((c) => c.id)]) };
}
const KIND: Record<string, string> = { sheet: "a whole sheet", fact: "a fact", field: "a field", block: "text" };
