import { z } from "zod";

/* =====================================================================
   QADIYA — Case import contract (v2)

   1) extractionSchema     → output of the ALGORITHM (reads the Word file)
   2) gameDesignSchema     → output of the ADMIN WIZARD / CASE MAP
   3) casePackageSchema    → both together = what the importer saves to the DB

   Every cross reference uses a stable KEY, never a display name:
     persons P-01 · evidence E-01 · scenes main_hall · statements S01
     posts POST-01 · reports = their document ref · clues CL-...
   ===================================================================== */

// ---------- keys ----------
export const personKey = z.string().regex(/^P-\d{2,}$/, "Person key must look like P-01");
export const evidenceKey = z.string().regex(/^E-\d{2,}$/, "Evidence key must look like E-01");
export const sceneKey = z.string().regex(/^[a-z0-9_]+$/, "Scene key must look like main_hall");
export const statementKey = z.string().regex(/^S\d{2,}$/, "Statement key must look like S01");
export const postKey = z.string().regex(/^POST-\d{2,}$/, "Post key must look like POST-01");
// CL- = an ordinary clue; DEV- / DOC- / BOOK- / CCTV- = a container the player opens (its type decides the
// viewer in the game). TV- and CAM- are reserved for viewers that are not built yet.
export const clueKey = z.string().regex(/^(CL|DEV|DOC|BOOK|CCTV|TV|CAM)-[A-Z0-9-]+$/, "Clue key must look like CL-E15 or DEV-LAPTOP-01");
export const containerKey = z.string().regex(/^(DEV|DOC|BOOK|CCTV)-[A-Z]+-\d{2,}$/, "Container key must look like DEV-LAPTOP-01");
export const regionKey = z.string().regex(/^R-\d{2,}$/, "Region key must look like R-01");

// a reference to any item of the case
export const itemRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), key: personKey }),
  z.object({ kind: z.literal("evidence"), key: evidenceKey }),
  z.object({ kind: z.literal("statement"), key: statementKey }),
  z.object({ kind: z.literal("post"), key: postKey }),
  z.object({ kind: z.literal("scene"), key: sceneKey }),
  z.object({ kind: z.literal("report"), key: z.string().min(1) }),
  z.object({ kind: z.literal("connection"), key: z.string().min(1) }),
]);

// ---------- shared ----------
const isoDateTime = z.iso.datetime({ offset: true });   // "2026-10-14T22:58:00+03:00"
const confidence = z.number().min(0).max(1);
const hidden = z.boolean();                              // true = from Part B
const source = z.string().min(1);                        // document ref where it was found

/* =====================================================================
   SECURITY RULES (must hold in every Player API)
   S1. Never send Part C data (ground_truth, clue importance, solution tables)
       before the player submits the conclusion.
   S2. Never send admin-only fields: description_parts, confidence, source,
       suggestions, personality / speaking style, character knowledge,
       region coordinates of clues, comparison rules.
   S3. A hidden item (and any text taken from a hidden document) is sent only
       after its own unlock rule fired for THIS player (progress_unlocks).
   S4. Player responses are built with explicit field lists (select / DTO),
       never by returning a whole database row.
   ===================================================================== */

/* =====================================================================
   1) EXTRACTION — produced by the algorithm from the Word file
   ===================================================================== */

export const caseSchema = z.object({
  case_number: z.string().min(1),
  title: z.string().min(1),
  case_type: z.string().min(1),
  priority: z.enum(["low", "medium", "high", "critical"]),
  incident_at: isoDateTime.nullable(),
  incident_location: z.string().nullable(),
  victim: personKey.nullable(),
  official_status: z.string().nullable(),
  file_reference: z.string().nullable(),
});

export const documentSchema = z.object({
  no: z.string(),                                  // A3, B4, C1
  ref: z.string(),
  title: z.string(),
  part: z.enum(["A", "B", "C"]),
  date_added: z.string().nullable(),
});

/* The 3D look of a person: the one definition, for the register, the character sheets, the admin page and the game.
   Every key is optional; a missing one = what the chosen model has. Nothing is guessed from the name. */
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "A colour is #RRGGBB").transform((v) => v.toUpperCase());
const shape = z.number().min(-1).max(1).optional();                 // 0 = the model's own face
export const appearanceSchema = z.object({
  base_id: z.string().trim().min(1).max(40).optional(),             // the model of the character library; missing = chosen by the server
  sex: z.enum(["male", "female"]).optional(),
  build: z.enum(["slim", "average", "heavy", "muscular"]).optional(),
  skin_tone: hexColor.optional(),
  hair_style: z.enum(["short", "long", "bald", "bob", "bun"]).optional(),
  hair_color: hexColor.optional(),
  facial_hair: z.enum(["none", "beard", "mustache"]).optional(),
  headwear: z.enum(["none", "hijab"]).optional(),
  headwear_color: hexColor.optional(),
  glasses: z.boolean().optional(),
  shirt_color: hexColor.optional(),
  trousers_color: hexColor.optional(),
  face_width: shape, jaw_length: shape, nose_size: shape,
  height: z.number().min(140).max(210).optional(),                  // centimetres
}).strict();

export const personSchema = z.object({
  key: personKey,                                  // from the file ("Ref." column) or generated in order of appearance
  name: z.string().trim().min(2, "A person's name needs at least 2 characters"),
  aliases: z.array(z.string()),                    // "O. Khatib", "Khatib", "Mr. Rami" ...
  role: z.enum(["victim", "suspect", "witness", "related"]),
  status_label: z.string().nullable(),
  age: z.number().int().min(0).max(120).nullable(),
  occupation: z.string().nullable(),
  relation_to_victim: z.string().nullable(),
  bio: z.string().nullable(),
  stated_alibi: z.string().nullable(),
  // Can the player interview / confront this person? null = the default rule (interrogableOf),
  // true / false = the admin's own choice in the review. Missing (an older request) = null.
  interrogable: z.boolean().nullable().default(null),
  appearance: appearanceSchema.nullable().default(null),
  hidden, source, confidence,
});

export const connectionSchema = z.object({
  key: z.string(),                                 // "P-01~P-02"
  person_a: personKey,
  person_b: personKey,
  label: z.string(),
  hidden, confidence,
});

export const sceneSchema = z.object({
  key: sceneKey,
  title: z.string(),
  description: z.string().nullable(),
  expected_image_file: z.string().nullable(),     // name to upload; the media step links the real file
  hidden, source,
});

export const evidenceSchema = z.object({
  key: evidenceKey,
  title: z.string(),
  media_type: z.enum(["image", "video", "object", "digital", "document"]),
  description: z.string().nullable(),              // includes transcriptions and log tables as text
  collected_at: isoDateTime.nullable(),
  collected_location: z.string().nullable(),
  found_in: evidenceKey.nullable().default(null), // the container it is stored in (files of a laptop, pages of a diary)
  description_parts: z.array(z.object({ text: z.string(), source: z.string(), hidden: z.boolean() })),
  associated_person: personKey.nullable(),        // only a link stated in Parts A/B — never inferred, never from Part C
  expected_file: z.string().nullable(),           // name the admin should upload ("E-13.mp4"); NOT proof that it exists
  hidden, source, confidence,
});

export const statementSchema = z.object({
  key: statementKey,
  ref: z.string().nullable(),                      // NDP-CID-2026-0417-S03
  person: personKey,
  type: z.enum(["witness", "suspect_initial", "other"]),
  title: z.string().nullable(),
  format: z.enum(["narrative", "qa"]),
  text: z.string().min(1),
  recorded_at: isoDateTime.nullable(),
  source: z.string().nullable(),
  hidden, confidence,
});

export const reportSchema = z.object({
  key: z.string().min(1),                          // its document ref
  report_type: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  report_date: isoDateTime.nullable(),
  content: z.string().min(1),
  hidden,
});

export const observationSchema = z.object({
  logged_at: isoDateTime.nullable(),
  location: z.string().nullable(),
  description: z.string().min(1),
  source: z.string().nullable(),
  related_evidence: evidenceKey.nullable(),
  hidden,
});

export const postSchema = z.object({
  key: postKey,
  author: personKey,
  platform: z.string().nullable(),
  posted_at: isoDateTime.nullable(),
  location: z.string().nullable(),
  caption: z.string().nullable(),
  expected_image_file: z.string().nullable(),
  image_description: z.string().nullable(),
  tagged: z.array(personKey),
  hidden, source,
});

// ----- ground truth (from PART C — Final Investigation Report) -----
export const groundTruthSchema = z.object({
  narrative: z.string().min(1),
  culprits: z.array(z.object({ person: personKey, role: z.string(), charge: z.string() })).min(1),
  eliminated: z.array(z.object({ person: personKey, reason: z.string(), established_by: z.array(itemRef) })),
  not_connected: z.array(z.object({ ref: itemRef.nullable(), text: z.string() })),
  timeline: z.array(z.object({
    seq: z.number().int().min(1),
    time: z.string().regex(/^\d{2}:\d{2}$/),
    event: z.string(),
    established_by: itemRef,
  })).min(1),
  principal_evidence: z.array(z.object({ refs: z.array(itemRef).min(1), explanation: z.string() })),
  corroborating_evidence: z.array(z.object({ refs: z.array(itemRef).min(1), explanation: z.string() })),
  relationships: z.array(z.object({
    from: personKey,
    verb: z.string(),
    to: z.discriminatedUnion("kind", [             // a person, or an object such as "the painting"
      z.object({ kind: z.literal("person"), key: personKey }),
      z.object({ kind: z.literal("object"), name: z.string().min(1) }),
    ]),
    evidence: evidenceKey.nullable(),
  })),
});

// ----- containers: exhibits the player opens (a laptop, a diary, a CCTV system) -----
// What is inside is read from evidence[].found_in only (one source of truth).
export const containerSchema = z.object({
  key: containerKey,                               // = its clue code, DEV-LAPTOP-01
  evidence: evidenceKey,                           // the exhibit that IS the container
  kind: z.enum(["device", "document", "book", "cctv"]),
  subtype: z.string().regex(/^[A-Z]+$/),           // LAPTOP, USB, DIARY …
  confidence,
});
const CONTENT_TYPES: Record<string, string[]> = {
  device: ["image", "document", "video", "digital"], document: ["image", "document"], book: ["image", "document"], cctv: ["video"],
};
const PREFIX: Record<string, string> = { device: "DEV", document: "DOC", book: "BOOK", cctv: "CCTV" };

// ----- clue candidates INFERRED from the ground truth -----
export const clueCandidateSchema = z.object({
  key: clueKey,                                    // CL-E15, CL-E13-E21 for a pair, CL-POST-03 for a post
  title: z.string(),
  refs: z.array(itemRef).min(1),                   // what the clue is made of (evidence, posts, statements ...)
  importance: z.enum(["critical", "supporting", "red_herring"]),
  reason: z.string(),                              // "listed under Principal Evidence"
  confidence,
});

// ----- suggestions: PROPOSALS ONLY -----
// Produced by heuristics and never trusted. The importer never reads them:
// a suggestion matters only after the admin turns it into design data
// (a character fact, an unlock rule, a comparison rule) in the wizard.
export const suggestionsSchema = z.object({
  lies: z.array(z.object({                         // claim in a statement contradicted by evidence
    person: personKey,
    statement: statementKey,
    claim: z.string(),
    contradicted_by: z.array(itemRef).min(1),
    confidence,
  })),
  reveals: z.array(z.object({                      // Part B item probably unlocked by an earlier finding
    target: itemRef,
    because_of: itemRef,
    confidence,
  })),
  lab_pairs: z.array(z.object({                    // "E-13 and E-21 ... corresponds"
    a: itemRef,
    b: itemRef,
    clue: clueKey.nullable(),
    confidence,
  })),
});

// ----- character sheets (Part C, section 8): SECRET, see S2 -----
// What makes the character admit a fact: ONE thing that exists in this file. An exhibit or a post becomes
// its clue when the case is saved (clueFor); a clue is never made for a reference that does not exist.
export const revealRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("evidence"), key: evidenceKey }),
  z.object({ kind: z.literal("post"), key: postKey }),
  z.object({ kind: z.literal("clue"), key: clueKey }),          // a clue candidate or a container of this file
]);
export const characterFactSchema = z.object({
  fact: z.string().trim().min(1),
  disclosure: z.enum(["free", "on_confront", "never"]),
  truthful: z.boolean(),                           // false = a lie. Always written in the file, never a default
  revealed_by: revealRef.nullable(),
}).refine((f) => (f.disclosure === "on_confront") === (f.revealed_by !== null),
  { message: "A fact has a reveal reference when, and only when, it is revealed on confrontation", path: ["revealed_by"] });
export const characterSheetSchema = z.object({
  person: personKey,
  personality: z.string().nullable(),
  speaking_style: z.string().nullable(),
  voice_name: z.string().nullable(),               // as written; checked against the interview voices by the service
  appearance: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).nullable(),   // same: checked by the service
  facts: z.array(characterFactSchema),
  source,
});
/* What section 8 says but could not be accepted. Nothing written there disappears in silence: each item keeps
   its original text, its place and every reason, and the case cannot be saved while one is still open. An item
   leaves the list only when the admin corrects it (it becomes a sheet, a fact or a field above) or removes it on
   purpose: then it stays here with removed = true, and the result of the import lists it under "not saved".
   `draft` holds only the values that were written clearly; an unclear one is null (never a guess). */
const rejectedBase = {
  source: z.string(),                              // "C1 > 8. Character Sheets > Character: Rami Qadri"
  original: z.string().min(1),                     // everything that was written, as text
  reasons: z.array(z.object({ code: z.string(), message: z.string() })).min(1),
  removed: z.boolean().default(false),
};
const rejectedPerson = personKey.nullable();       // whose sheet it is in; null = not known (an item inside a rejected sheet)
const rejectedFactSchema = z.object({
  kind: z.literal("fact"), person: rejectedPerson, ...rejectedBase,
  draft: z.object({
    fact: z.string(),
    disclosure: characterFactSchema.shape.disclosure.nullable(),
    truthful: z.boolean().nullable(),
    revealed_by: revealRef.nullable(),
  }),
});
const rejectedFieldSchema = z.object({ kind: z.literal("field"), person: rejectedPerson, ...rejectedBase, label: z.string(), value: z.string() });
const rejectedBlockSchema = z.object({ kind: z.literal("block"), person: rejectedPerson, ...rejectedBase, title: z.string() });
const rejectedSheetSchema = z.object({
  kind: z.literal("sheet"), ...rejectedBase,
  name: z.string(),                                // the name as written; the admin chooses the person
  sheet: characterSheetSchema.omit({ person: true, source: true }),
  inner: z.array(z.discriminatedUnion("kind", [rejectedFactSchema, rejectedFieldSchema, rejectedBlockSchema])),
});
export const rejectedCharacterSchema = z.discriminatedUnion("kind", [rejectedSheetSchema, rejectedFactSchema, rejectedFieldSchema, rejectedBlockSchema]);

export const issueSchema = z.object({
  level: z.enum(["error", "warning"]),
  code: z.string(),                                // MISSING_PART_C, UNKNOWN_PERSON, BAD_DATE ...
  message: z.string(),
  location: z.string().nullable(),
  original: z.string().optional(),                 // the text of the file that is NOT in this extraction because of it
});

export const unclassifiedSchema = z.object({
  heading: z.string().nullable(),
  text: z.string(),
  location: z.string().nullable(),
});

export const extractionSchema = z.object({
  case: caseSchema,
  summaries: z.object({
    short_description: z.string().nullable(),
    summary_text: z.string().nullable(),
    initial_brief: z.string().nullable(),
  }),
  documents: z.array(documentSchema),
  persons: z.array(personSchema),
  connections: z.array(connectionSchema),
  scenes: z.array(sceneSchema),
  evidence: z.array(evidenceSchema),
  statements: z.array(statementSchema),
  reports: z.array(reportSchema),
  observations: z.array(observationSchema),
  posts: z.array(postSchema),
  ground_truth: groundTruthSchema.nullable(),      // null is allowed HERE so the admin gets a full error report
  containers: z.array(containerSchema).default([]),
  clue_candidates: z.array(clueCandidateSchema),
  // a file (or an older request) without section 8 has none
  characters: z.array(characterSheetSchema).default([]),
  characters_rejected: z.array(rejectedCharacterSchema).default([]),
  suggestions: suggestionsSchema,
  issues: z.array(issueSchema),
  unclassified: z.array(unclassifiedSchema),
});

/* ---------- reference integrity ----------
   Builds the set of keys of every collection and checks EVERY reference.
   Used by the import gate (extraction only) and by the case package
   (extraction + design).                                                   */
type Ctx = z.RefinementCtx;
type Path = (string | number)[];
type Keys = Record<"person" | "evidence" | "statement" | "post" | "scene" | "report" | "connection", Set<string>>;

function uniqueKeys(items: { key: string }[], path: Path, ctx?: Ctx): Set<string> {
  const set = new Set<string>();
  items.forEach((it, i) => {
    if (set.has(it.key)) ctx?.addIssue({ code: "custom", path: [...path, i, "key"], message: `Duplicate key ${it.key}` });
    set.add(it.key);
  });
  return set;
}

// without ctx: just collect the keys (no issues reported)
function extractionKeys(x: z.infer<typeof extractionSchema>, ctx?: Ctx): Keys {
  return {
    person: uniqueKeys(x.persons, ["persons"], ctx),
    evidence: uniqueKeys(x.evidence, ["evidence"], ctx),
    statement: uniqueKeys(x.statements, ["statements"], ctx),
    post: uniqueKeys(x.posts, ["posts"], ctx),
    scene: uniqueKeys(x.scenes, ["scenes"], ctx),
    report: uniqueKeys(x.reports, ["reports"], ctx),
    connection: uniqueKeys(x.connections, ["connections"], ctx),
  };
}

function need(set: Set<string>, key: string | null | undefined, path: Path, ctx: Ctx, what: string) {
  if (key != null && !set.has(key)) ctx.addIssue({ code: "custom", path, message: `Unknown ${what} key ${key}` });
}
function needRef(keys: Keys, ref: z.infer<typeof itemRef> | null, path: Path, ctx: Ctx) {
  if (ref) need(keys[ref.kind], ref.key, [...path, "key"], ctx, ref.kind);
}

function checkExtractionRefs(x: z.infer<typeof extractionSchema>, ctx: Ctx): Keys {
  const k = extractionKeys(x, ctx);
  need(k.person, x.case.victim, ["case", "victim"], ctx, "person");
  x.connections.forEach((c, i) => {
    need(k.person, c.person_a, ["connections", i, "person_a"], ctx, "person");
    need(k.person, c.person_b, ["connections", i, "person_b"], ctx, "person");
  });
  x.evidence.forEach((e, i) => need(k.person, e.associated_person, ["evidence", i, "associated_person"], ctx, "person"));
  x.statements.forEach((s, i) => need(k.person, s.person, ["statements", i, "person"], ctx, "person"));
  x.observations.forEach((o, i) => need(k.evidence, o.related_evidence, ["observations", i, "related_evidence"], ctx, "evidence"));
  x.posts.forEach((p, i) => {
    need(k.person, p.author, ["posts", i, "author"], ctx, "person");
    p.tagged.forEach((t, j) => need(k.person, t, ["posts", i, "tagged", j], ctx, "person"));
  });
  x.clue_candidates.forEach((c, i) => c.refs.forEach((r, j) => needRef(k, r, ["clue_candidates", i, "refs", j], ctx)));
  uniqueKeys(x.clue_candidates, ["clue_candidates"], ctx);
  checkContainers(x, k, ctx);
  checkCharacters(x, k, ctx);

  const g = x.ground_truth;
  if (g) {
    const gp: Path = ["ground_truth"];
    g.culprits.forEach((c, i) => need(k.person, c.person, [...gp, "culprits", i, "person"], ctx, "person"));
    g.eliminated.forEach((e, i) => {
      need(k.person, e.person, [...gp, "eliminated", i, "person"], ctx, "person");
      e.established_by.forEach((r, j) => needRef(k, r, [...gp, "eliminated", i, "established_by", j], ctx));
    });
    g.not_connected.forEach((n, i) => needRef(k, n.ref, [...gp, "not_connected", i, "ref"], ctx));
    g.timeline.forEach((t, i) => needRef(k, t.established_by, [...gp, "timeline", i, "established_by"], ctx));
    g.principal_evidence.forEach((p, i) => p.refs.forEach((r, j) => needRef(k, r, [...gp, "principal_evidence", i, "refs", j], ctx)));
    g.corroborating_evidence.forEach((p, i) => p.refs.forEach((r, j) => needRef(k, r, [...gp, "corroborating_evidence", i, "refs", j], ctx)));
    g.relationships.forEach((r, i) => {
      need(k.person, r.from, [...gp, "relationships", i, "from"], ctx, "person");
      if (r.to.kind === "person") need(k.person, r.to.key, [...gp, "relationships", i, "to", "key"], ctx, "person");
      need(k.evidence, r.evidence, [...gp, "relationships", i, "evidence"], ctx, "evidence");
    });
    const seqs = g.timeline.map((t) => t.seq);
    if (new Set(seqs).size !== seqs.length) ctx.addIssue({ code: "custom", path: [...gp, "timeline"], message: "Duplicate timeline seq" });
  }
  return k;
}

// character sheets: a known person, one sheet each, and every reveal reference exists in this case
function checkCharacters(x: z.infer<typeof extractionSchema>, k: Keys, ctx: Ctx) {
  const clues = new Set([...x.clue_candidates.map((c) => c.key), ...x.containers.map((c) => c.key)]);
  const seen = new Set<string>();
  x.characters.forEach((c, i) => {
    need(k.person, c.person, ["characters", i, "person"], ctx, "person");
    if (seen.has(c.person)) ctx.addIssue({ code: "custom", path: ["characters", i, "person"], message: `${c.person} has two character sheets` });
    seen.add(c.person);
    c.facts.forEach((f, j) => {
      const r = f.revealed_by;
      if (r) need(r.kind === "clue" ? clues : k[r.kind], r.key, ["characters", i, "facts", j, "revealed_by", "key"], ctx, r.kind);
    });
  });
  // an open rejected item belongs to a person of the file (its form writes into that person's sheet)
  x.characters_rejected.forEach((r, i) => {
    if (!r.removed && r.kind !== "sheet") need(k.person, r.person, ["characters_rejected", i, "person"], ctx, "person");
  });
}

// containers: every "Found In" points to a container of the right kind, one level only, no loops
function checkContainers(x: z.infer<typeof extractionSchema>, k: Keys, ctx: Ctx) {
  uniqueKeys(x.containers, ["containers"], ctx);
  const box = new Map<string, z.infer<typeof containerSchema>>();
  x.containers.forEach((c, i) => {
    need(k.evidence, c.evidence, ["containers", i, "evidence"], ctx, "evidence");
    if (box.has(c.evidence)) ctx.addIssue({ code: "custom", path: ["containers", i, "evidence"], message: `${c.evidence} is two containers` });
    if (!c.key.startsWith(PREFIX[c.kind] + "-"))
      ctx.addIssue({ code: "custom", path: ["containers", i, "key"], message: `${c.key} does not match its kind ${c.kind} (${PREFIX[c.kind]}-)` });
    box.set(c.evidence, c);
  });
  const ev = new Map(x.evidence.map((e) => [e.key, e]));
  x.evidence.forEach((e, i) => {
    if (!e.found_in) return;
    const p: Path = ["evidence", i, "found_in"];
    if (e.found_in === e.key) return ctx.addIssue({ code: "custom", path: p, message: `${e.key} cannot be found in itself` });
    if (!ev.has(e.found_in)) return ctx.addIssue({ code: "custom", path: p, message: `Unknown evidence key ${e.found_in}` });
    const c = box.get(e.found_in);
    if (!c) return ctx.addIssue({ code: "custom", path: p, message: `${e.found_in} holds ${e.key} but is not a container (choose its kind)` });
    if (ev.get(e.found_in)!.found_in)
      ctx.addIssue({ code: "custom", path: p, message: `${e.found_in} is itself inside another exhibit: only one level is allowed` });
    if (!CONTENT_TYPES[c.kind].includes(e.media_type))
      ctx.addIssue({ code: "custom", path: ["evidence", i, "media_type"],
        message: `${e.key} is ${e.media_type}, but a ${c.kind} can only hold ${CONTENT_TYPES[c.kind].join(" / ")}` });
  });
  x.containers.forEach((c, i) => {
    if (!x.evidence.some((e) => e.found_in === c.evidence))
      ctx.addIssue({ code: "custom", path: ["containers", i], message: `${c.key} (${c.evidence}) is empty: nothing is found in it` });
  });
  // a clue with a container code must be about that container only
  x.clue_candidates.forEach((cl, i) => {
    if (cl.key.startsWith("CL-")) return;
    const c = x.containers.find((b) => b.key === cl.key);
    if (!c || cl.refs.length !== 1 || cl.refs[0].kind !== "evidence" || cl.refs[0].key !== c.evidence)
      ctx.addIssue({ code: "custom", path: ["clue_candidates", i, "key"], message: `${cl.key} is a container code but is not that container's clue` });
  });
}

/* ---------- import gate ----------
   The importer only accepts an extraction that:
   - has a ground truth (Part C present)
   - has no "error" issue
   - has no unclassified block left (the admin must classify or dismiss it)
   - has no open rejected item of the character sheets (corrected, or removed on purpose)
   - has unique keys and NO reference to a missing key                       */
export const importReadyExtractionSchema = extractionSchema
  .extend({ ground_truth: groundTruthSchema })
  .superRefine((x, ctx) => {
    if (x.issues.some((i) => i.level === "error"))
      ctx.addIssue({ code: "custom", path: ["issues"], message: "Resolve all errors before importing" });
    if (x.unclassified.length > 0)
      ctx.addIssue({ code: "custom", path: ["unclassified"], message: "Classify or dismiss all unclassified blocks" });
    x.characters_rejected.forEach((r, i) => {
      if (!r.removed) ctx.addIssue({ code: "custom", path: ["characters_rejected", i], message: "Correct or remove this part of the character sheets" });
    });
    checkExtractionRefs(x, ctx);
  });

/* =====================================================================
   2) GAME DESIGN — filled by the admin in the wizard and on the case map
   ===================================================================== */

export const settingsSchema = z.object({
  case_status: z.enum(["unsolved", "cold", "open"]).default("unsolved"),
  initial_points: z.number().int().positive().default(100),
  cost_start_interview: z.number().int().min(0).default(5),
  cost_confront: z.number().int().min(0).default(2),
  cost_visual_comparison: z.number().int().min(0).default(5),
  cost_advanced_enhance: z.number().int().min(0).default(3),
  weights: z.object({
    people: z.number(), evidence: z.number(), timeline: z.number(),
    relationships: z.number(), efficiency: z.number(),
  }).default({ people: 0.35, evidence: 0.25, timeline: 0.2, relationships: 0.1, efficiency: 0.1 })
    .refine((w) => Math.abs(w.people + w.evidence + w.timeline + w.relationships + w.efficiency - 1) < 1e-9,
      "Weights must add up to 1"),
});

export const characterSchema = z.object({
  person: personKey,
  interrogable: z.boolean(),
  personality: z.string().nullable(),
  speaking_style: z.string().nullable(),
  knowledge: z.array(z.object({
    fact: z.string().min(1),
    disclosure: z.enum(["free", "on_confront", "never"]),
    truthful: z.boolean(),                         // false = a lie
    reveal_clue: clueKey.nullable(),
  }).refine((k) => k.disclosure !== "on_confront" || k.reveal_clue !== null,
    "A fact revealed on confrontation needs a clue")),
});

export const clueSchema = z.object({
  key: clueKey,
  title: z.string(),
  description: z.string().nullable(),
  evidence: evidenceKey.nullable(),                // clues.evidence_id (v4.3)
  importance: z.enum(["critical", "supporting", "red_herring"]).nullable(),  // null = not part of the solution
});

export const unlockRuleSchema = z.object({
  trigger: z.enum(["clue_found", "confront"]),
  clue: clueKey,
  person: personKey.nullable(),                    // required for "confront"
  reveals: itemRef,                                // exactly one target per rule
  notify_message: z.string().nullable(),
}).refine((r) => r.trigger !== "confront" || r.person !== null, "A confront rule needs a person");

const rect = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0), h: z.number().gt(0) })
  .refine((r) => r.x + r.w <= 1 && r.y + r.h <= 1, "Rectangle must be inside the image");

export const regionSchema = z.object({
  key: regionKey,
  on: z.discriminatedUnion("kind", [               // the image the region is drawn on
    z.object({ kind: z.literal("scene"), key: sceneKey }),
    z.object({ kind: z.literal("evidence"), key: evidenceKey }),
    z.object({ kind: z.literal("post"), key: postKey }),
  ]),
  type: z.enum(["object", "text", "area"]),
  rect,
  linked_evidence: evidenceKey.nullable(),         // image_regions.linked_evidence_id (v4.2)
  clue: clueKey.nullable(),
  observed_details: z.string().nullable(),
  revealed_text: z.string().nullable(),
  enhanced_file: z.string().nullable(),
  min_overlap: z.number().min(0).max(1).default(0.3),
});

export const comparisonRuleSchema = z.object({
  region_a: regionKey,
  region_b: regionKey,
  min_similarity: z.number().min(0).max(1).default(0.6),
  result_clue: clueKey,
}).refine((r) => r.region_a !== r.region_b, "Compare two different regions");

export const gameDesignSchema = z.object({
  settings: settingsSchema,
  characters: z.array(characterSchema),
  clues: z.array(clueSchema),
  unlock_rules: z.array(unlockRuleSchema),
  regions: z.array(regionSchema),
  comparison_rules: z.array(comparisonRuleSchema),
});

/* =====================================================================
   3) CASE PACKAGE — what the importer saves (one transaction)
   ===================================================================== */
export const casePackageSchema = z.object({
  extraction: importReadyExtractionSchema,
  design: gameDesignSchema,
}).superRefine(({ extraction: x, design: d }, ctx) => {
  const k = extractionKeys(x);                    // the gate already reported extraction problems
  const clues = uniqueKeys(d.clues, ["design", "clues"], ctx);
  const regions = uniqueKeys(d.regions, ["design", "regions"], ctx);
  const dp: Path = ["design"];

  d.characters.forEach((c, i) => {
    need(k.person, c.person, [...dp, "characters", i, "person"], ctx, "person");
    c.knowledge.forEach((f, j) => need(clues, f.reveal_clue, [...dp, "characters", i, "knowledge", j, "reveal_clue"], ctx, "clue"));
  });
  d.clues.forEach((c, i) => need(k.evidence, c.evidence, [...dp, "clues", i, "evidence"], ctx, "evidence"));
  d.unlock_rules.forEach((r, i) => {
    need(clues, r.clue, [...dp, "unlock_rules", i, "clue"], ctx, "clue");
    need(k.person, r.person, [...dp, "unlock_rules", i, "person"], ctx, "person");
    needRef(k, r.reveals, [...dp, "unlock_rules", i, "reveals"], ctx);
  });
  d.regions.forEach((r, i) => {
    need(k[r.on.kind], r.on.key, [...dp, "regions", i, "on", "key"], ctx, r.on.kind);
    need(k.evidence, r.linked_evidence, [...dp, "regions", i, "linked_evidence"], ctx, "evidence");
    need(clues, r.clue, [...dp, "regions", i, "clue"], ctx, "clue");
  });
  d.comparison_rules.forEach((c, i) => {
    need(regions, c.region_a, [...dp, "comparison_rules", i, "region_a"], ctx, "region");
    need(regions, c.region_b, [...dp, "comparison_rules", i, "region_b"], ctx, "region");
    need(clues, c.result_clue, [...dp, "comparison_rules", i, "result_clue"], ctx, "clue");
  });
});

export type Extraction = z.infer<typeof extractionSchema>;
export type RevealRef = z.infer<typeof revealRef>;
export type CharacterSheet = z.infer<typeof characterSheetSchema>;
export type RejectedCharacter = z.infer<typeof rejectedCharacterSchema>;

/** A person can be interviewed unless the admin chose otherwise; by default the victim cannot.
    "The victim" is what the admin confirmed in the review: case.victim, or the role "victim".
    Never guessed from a name or free text. */
export function interrogableOf(p: { key: string; role: string; interrogable?: boolean | null }, victim: string | null): boolean {
  if (typeof p.interrogable === "boolean") return p.interrogable;
  return !(p.key === victim || p.role === "victim");
}
export type GameDesign = z.infer<typeof gameDesignSchema>;
export type CasePackage = z.infer<typeof casePackageSchema>;
