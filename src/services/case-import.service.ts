import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { extractCase } from "../importer/extract.js";
import { DocxReadError } from "../importer/read-docx.js";
import { compareCases, type Change } from "../importer/changes.js";
import { actionOf, liveProblems } from "../importer/issue-policy.js";
import { signOriginal, verifyOriginal } from "./import-original.service.js";
import { extractionSchema, importReadyExtractionSchema, interrogableOf, rejectedCharacterSchema, type Extraction } from "../importer/schema.js";
import { dayOf, toIso } from "../importer/util/dates.js";
import type { Prisma } from "../generated/prisma/client.js";
import { mediaUrlsOf } from "./case-media.service.js";
import { withDraftCase } from "./draft-guard.service.js";
import { removeUnreferenced } from "./file-refs.service.js";
import { checkReachability } from "./reachability.service.js";
import { lockLooks, resolveLooks, savedLook, type LookOf } from "./character-look.service.js";
import { appearanceSchema, VOICE_NAMES, type Appearance } from "../validators/knowledge.validator.js";

/* =====================================================================
   استيراد قضية من ملف Word (للأدمن)
     preview   → بيقرا الملف وبيرجّع الناتج + المشاكل + الأصل موقّع   (ما بيكتب إشي)
     validate  → بيفحص الـJSON بعد تعديل الأدمن وبيقارنه بالأصل      (ما بيكتب إشي)
     commit    → بيتأكد من الأصل ومن موافقات الأدمن، وبيكتب كل إشي بـ transaction وحدة كـ draft
     publish   → بيتأكد إنها كاملة وبيخليها published
   ===================================================================== */

export interface Problem {
  level: "error" | "warning";
  code: string;
  message: string;
  location: string | null;         // مكانها بملف الورد ("A6 > Post by: X")
  path: string | null;             // مكانها بالـJSON ("persons.2.name")
  fix_in_word?: true;              // ما بتتصلّح بالمراجعة: لازم ملف Word مصحّح
  existing?: SavedCase;            // the case that is already in the database
}

type Tx = Prisma.TransactionClient;
const date = (iso: string | null) => (iso ? new Date(iso) : null);

// ---------- المشاكل ----------

// أطوال أعمدة الداتابيس: أطول من هيك الكتابة بتفشل، فالأحسن نحكي للأدمن وين
function lengthProblems(x: Extraction): Problem[] {
  const out: Problem[] = [];
  const max = (value: string | null | undefined, limit: number, path: string) => {
    if (value && value.length > limit)
      out.push({ level: "error", code: "TOO_LONG", message: `Must be at most ${limit} characters (now ${value.length}).`, location: null, path });
  };
  max(x.case.case_number, 30, "case.case_number");
  max(x.case.title, 200, "case.title");
  max(x.case.case_type, 50, "case.case_type");
  max(x.case.incident_location, 255, "case.incident_location");
  max(x.case.official_status, 100, "case.official_status");
  x.persons.forEach((p, i) => {
    max(p.name, 120, `persons.${i}.name`);
    max(p.status_label, 60, `persons.${i}.status_label`);
    max(p.relation_to_victim, 120, `persons.${i}.relation_to_victim`);
    max(p.occupation, 120, `persons.${i}.occupation`);
  });
  x.connections.forEach((c, i) => {
    max(c.label, 100, `connections.${i}.label`);
    if (c.person_a === c.person_b)
      out.push({ level: "error", code: "SELF_CONNECTION", message: "A connection needs two different people.", location: null, path: `connections.${i}.person_b` });
  });
  x.evidence.forEach((e, i) => {
    max(e.key, 20, `evidence.${i}.key`);
    max(e.title, 200, `evidence.${i}.title`);
    max(e.source, 150, `evidence.${i}.source`);
    max(e.collected_location, 200, `evidence.${i}.collected_location`);
  });
  x.scenes.forEach((s, i) => { max(s.key, 30, `scenes.${i}.key`); max(s.title, 200, `scenes.${i}.title`); });
  x.statements.forEach((s, i) => { max(s.title, 200, `statements.${i}.title`); max(s.source, 150, `statements.${i}.source`); });
  x.reports.forEach((r, i) => {
    max(r.report_type, 50, `reports.${i}.report_type`);
    max(r.title, 200, `reports.${i}.title`);
    max(r.author, 120, `reports.${i}.author`);
    max(r.key, 150, `reports.${i}.key`);
  });
  x.observations.forEach((o, i) => { max(o.location, 200, `observations.${i}.location`); max(o.source, 150, `observations.${i}.source`); });
  x.posts.forEach((p, i) => { max(p.platform, 30, `posts.${i}.platform`); max(p.location, 200, `posts.${i}.location`); });
  x.clue_candidates.forEach((c, i) => { max(c.key, 30, `clue_candidates.${i}.key`); max(c.title, 200, `clue_candidates.${i}.title`); });
  x.ground_truth?.timeline.forEach((t, i) => max(t.event, 200, `ground_truth.timeline.${i}.event`));
  x.ground_truth?.relationships.forEach((r, i) => max(r.verb, 30, `ground_truth.relationships.${i}.verb`));
  return out;
}

// the victim can be interviewed only if the admin chose it (a victim who is alive, or on purpose): a warning, not an error
function victimProblems(x: Extraction): Problem[] {
  return x.persons.flatMap((p, i) =>
    (p.key === x.case.victim || p.role === "victim") && interrogableOf(p, x.case.victim)
      ? [{ level: "warning" as const, code: "VICTIM_INTERROGABLE", location: null, path: `persons.${i}.interrogable`,
           message: `${p.name || p.key} is the victim and can be interviewed. Leave it on only if the victim is alive or it is meant so.` }]
      : []);
}

// ---------- character sheets (Part C, section 8) ----------
// the same limits as the Characters page (knowledge.validator), so a saved sheet can always be edited there
const SHEET_LIMITS = { personality: 4000, speaking_style: 1000, fact: 1000, facts: 50 };

// one of the interview voices, by its name (upper / lower case does not matter). Never a guess: anything else is null
const voiceNamed = (name: string) => VOICE_NAMES.find((v) => v.toLowerCase() === name.trim().toLowerCase()) ?? null;

function characterProblems(x: Extraction): Problem[] {
  const out: Problem[] = [];
  x.characters.forEach((c, i) => {
    const p = x.persons.find((q) => q.key === c.person);
    const name = p?.name ?? c.person;
    const add = (level: Problem["level"], code: string, message: string, path: string) =>
      out.push({ level, code, message: `${name}: ${message}`, location: c.source, path: `characters.${i}.${path}` });
    const max = (value: string | null, limit: number, path: string) => {
      if (value && value.length > limit) add("error", "TOO_LONG", `must be at most ${limit} characters (now ${value.length}).`, path);
    };
    max(c.personality, SHEET_LIMITS.personality, "personality");
    max(c.speaking_style, SHEET_LIMITS.speaking_style, "speaking_style");
    c.facts.forEach((f, j) => max(f.fact, SHEET_LIMITS.fact, `facts.${j}.fact`));
    // the interview only admits true facts (interrogation.service), so such a lie never comes out in the game
    c.facts.forEach((f, j) => {
      if (f.disclosure === "on_confront" && !f.truthful)
        add("warning", "LIE_WHEN_CONFRONTED", `fact ${j + 1} is a Lie told When Confronted. A confrontation only brings out true facts, so the player will never hear it. For a lie the character tells, write Free; for what the evidence brings out, write True.`, `facts.${j}.truthful`);
    });
    if (c.facts.length > SHEET_LIMITS.facts) add("error", "TOO_MANY_FACTS", `at most ${SHEET_LIMITS.facts} facts (now ${c.facts.length}).`, "facts");

    if (c.voice_name === null) add("warning", "VOICE_NOT_SET", "no voice is chosen, so the default voice is used.", "voice_name");
    else if (!voiceNamed(c.voice_name)) add("error", "UNKNOWN_VOICE", `"${c.voice_name}" is not an interview voice. Use one of: ${VOICE_NAMES.join(", ")}.`, "voice_name");

    const look = appearanceSchema.safeParse(c.appearance ?? {});
    if (!look.success)
      for (const e of look.error.issues) add("error", "BAD_APPEARANCE", `${e.path.join(".").replace(/_/g, " ") || "the look"}: ${e.message}`, ["appearance", ...e.path].join("."));

    if (p && !interrogableOf(p, x.case.victim))
      add("warning", "CHARACTER_NOT_INTERROGABLE", "cannot be interviewed, so this character sheet is not used in the game.", "person");
  });
  return out;
}

// what section 8 says but could not be accepted: every reason, at its place. Read from the items themselves, not
// from extraction.issues, so dropping an issue never lets one through
function rejectedProblems(list: unknown): Problem[] {
  const parsed = rejectedCharacterSchema.array().safeParse(list ?? []);
  if (!parsed.success) return [];                    // the shape errors come from the gate
  return parsed.data.flatMap((r, i) => {
    if (r.removed) return [];
    const at = (item: { reasons: { code: string; message: string }[]; source: string }, path: string) =>
      item.reasons.map((q): Problem => ({ level: "error", code: q.code, message: q.message, location: item.source, path }));
    return [...at(r, `characters_rejected.${i}`),
      ...(r.kind === "sheet" ? r.inner.flatMap((n, j) => at(n, `characters_rejected.${i}.inner.${j}`)) : [])];
  });
}

// ---------- is this case saved already? ----------
export interface SavedCase { case_id: string; case_number: string; title: string; publish_status: string }
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const described = (c: SavedCase) => `${c.publish_status === "draft" ? "saved as a draft" : c.publish_status} ("${c.title}")`;

/* The same Word file again must never quietly become a second case:
     - its number (as edited) is taken                      → error, nothing can be saved
     - the number in the file is taken and was changed here → that change must be confirmed (Review changes)
     - another case has the same title                      → warning */
async function savedCases(original: Extraction, edited: Partial<Extraction>, changes: Change[] | null): Promise<Problem[]> {
  const number = text(edited.case?.case_number), fileNumber = text(original.case.case_number);
  const titles = [...new Set([text(edited.case?.title), text(original.case.title)].filter((t) => t !== null))];
  const found = (await prisma.cases.findMany({
    where: { OR: [{ case_number: { in: [number, fileNumber].filter((n) => n !== null) } }, ...titles.map((t) => ({ title: { equals: t, mode: "insensitive" as const } }))] },
    orderBy: { case_id: "asc" }, select: { case_id: true, case_number: true, title: true, publish_status: true },
  })).map((c): SavedCase => ({ ...c, case_id: String(c.case_id) }));

  const at = { location: null, path: "case.case_number" };
  const taken = found.find((c) => c.case_number === number);
  if (taken) return [{ level: "error", code: "CASE_NUMBER_EXISTS", ...at, existing: taken, message: `A case numbered ${number} already exists: ${described(taken)}.` }];

  const source = found.find((c) => c.case_number === fileNumber);
  if (source) {
    const message = `The number in the Word file, ${fileNumber}, is already ${described(source)}. Saving this one makes a second, separate case.`;
    const change = changes?.find((c) => c.path === at.path);
    if (change) { change.approval = true; change.reasons = [...change.reasons, { code: "FILE_NUMBER_EXISTS", message }]; }
    return [{ level: "warning", code: "FILE_NUMBER_EXISTS", ...at, existing: source, message }];
  }
  // the title as edited here first, then the title of the file
  const now = titles[0]?.toLowerCase();
  const same = found.find((c) => c.title.toLowerCase() === now) ?? found[0];
  return (same ? [same] : []).map((c) => ({ level: "warning", code: "SAME_TITLE_EXISTS", ...at, path: "case.title", existing: c,
    message: `Another case has the same title: ${c.case_number}, ${described(c)}. Check that this is not the same case again.` }));
}

export interface Review {
  ready: boolean;                  // no error is left (the changes are confirmed separately, when saving)
  problems: Problem[];
  changes: Change[] | null;        // null = the edited case has no valid shape yet, so it cannot be compared
  fingerprint: string | null;      // of exactly this case and these changes; the confirmations are sent with it
  /** by person key: the look the game will show, with the model of the library that was written or chosen */
  looks: Record<string, { look: LookOf["look"]; sex_known: boolean }>;
}

/* Everything about an edited case: the reading errors, the rules of the import, the limits of the database,
   the case number, and what is different from the Word file.
   `original` is what the reader made (verified, see import-original.service). The reading issues come from IT:
   the list in the edited case is ignored, so dropping an issue there changes nothing. */
export async function reviewCase(original: Extraction, x: unknown): Promise<Review> {
  const problems: Problem[] = [];
  const body = (x ?? {}) as Partial<Extraction>;

  // "fix" is looked for again in the edited case (liveProblems); "exclude" is a change that must be confirmed
  for (const i of original.issues) {
    const action = actionOf(i);
    if (action === "block" || action === "note")
      problems.push({ level: i.level, code: i.code, message: i.message, location: i.location, path: null, ...(action === "block" ? { fix_in_word: true as const } : {}) });
  }

  const rejected = rejectedProblems(body.characters_rejected);
  problems.push(...rejected);

  const shape = extractionSchema.safeParse(x);
  const live = shape.success ? liveProblems(shape.data).map((p): Problem => ({ ...p, location: null })) : [];
  problems.push(...live);

  const gate = importReadyExtractionSchema.safeParse(withoutIssues(x));
  if (!gate.success)
    for (const i of gate.error.issues) {
      if (i.path[0] === "characters_rejected" && i.path.length === 2 && rejected.length) continue;   // the reasons are above
      const path = i.path.join(".");
      if (live.some((p) => p.level === "error" && p.path === path)) continue;
      problems.push({ level: "error", code: "SCHEMA", message: i.message, location: null, path });
    }

  if (shape.success) problems.push(...lengthProblems(shape.data), ...victimProblems(shape.data), ...characterProblems(shape.data));

  const compared = shape.success ? compareCases(original, shape.data) : { changes: null, fingerprint: null };
  problems.push(...(await savedCases(original, body, compared.changes)));
  return { ready: !problems.some((p) => p.level === "error"), problems, ...compared, looks: shape.success ? castOf(shape.data) : {} };
}
/** how everybody of the file will look in the game: what the register and the sheets say, the rest chosen (character-look.service) */
function castOf(x: Extraction): Record<string, { look: LookOf["look"]; sex_known: boolean }> {
  const sheets = new Map(x.characters.map((c) => [c.person, c]));
  const looks = resolveLooks(x.persons.map((p) => ({
    key: p.key, age: p.age, relation_to_victim: p.relation_to_victim, voice_name: sheets.get(p.key)?.voice_name ?? null,
    saved: savedLook({ ...p.appearance, ...sheets.get(p.key)?.appearance }),
  })));
  return Object.fromEntries(x.persons.map((p, i) => [p.key, { look: looks[i].look, sex_known: looks[i].sexKnown }]));
}
// the errors of the reader are decided from the original, above
const withoutIssues = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? { ...x, issues: [] } : x);

// ---------- preview ----------
export async function previewCase(file: Buffer, adminId: bigint) {
  let extraction: Extraction;
  try {
    extraction = await extractCase(file);
  } catch (err) {
    if (err instanceof DocxReadError) throw new HttpError(400, err.message, err.code);
    throw err;
  }
  return { extraction, original: signOriginal(extraction, adminId), ...(await reviewCase(extraction, extraction)) };
}

// ---------- validate ----------
export async function validateCase(sentOriginal: unknown, x: unknown, adminId: bigint): Promise<Review> {
  return reviewCase(verifyOriginal(sentOriginal, adminId), x);
}

// ---------- commit ----------
export interface CommitResult {
  caseId: bigint;
  counts: Record<string, number>;
  /* what the file or the review says and the database does not have:
       excluded    left out by the admin, who confirmed it in the review
       not_stored  read and part of the case, but there is no place for it in the database */
  notSaved: { kind: "excluded" | "not_stored"; what: string; reason: string; text: string | null; location: string | null }[];
}
export interface Approvals { fingerprint: string; items: string[] }

export async function commitCase(sent: { extraction: unknown; original?: unknown; approvals?: Approvals }, userId: bigint): Promise<CommitResult> {
  const original = verifyOriginal(sent.original, userId);
  // ممنوع نثق بالـclient: نفس الفحص كامل كمان مرة، والفروقات بتنحسب هون
  const review = await reviewCase(original, sent.extraction);
  const errors = review.problems.filter((p) => p.level === "error");
  if (errors.some((p) => p.code === "CASE_NUMBER_EXISTS"))
    throw new HttpError(409, "A case with this number already exists", "CASE_NUMBER_EXISTS", { ...review });
  if (errors.length || !review.changes) throw new HttpError(422, "The case is not ready to be saved", "NOT_READY", { ...review });

  // the confirmations are for exactly this case: the same fingerprint, every change that needs one, and nothing else
  const given = new Set(sent.approvals?.items);
  const missing = review.changes.filter((c) => c.approval && !given.has(c.id));
  const known = new Set(review.changes.map((c) => c.id));
  if (sent.approvals?.fingerprint !== review.fingerprint || missing.length || [...given].some((id) => !known.has(id)))
    throw new HttpError(422, missing.length
      ? `${missing.length} change${missing.length === 1 ? " is" : "s are"} not confirmed. Check Review changes, then save again.`
      : "The case was changed after its changes were confirmed. Check Review changes, then save again.", "CHANGES_NOT_CONFIRMED", { ...review });

  const x = importReadyExtractionSchema.parse(withoutIssues(sent.extraction));
  const excluded = review.changes.filter((c) => c.kind === "lost" || c.kind === "removed" || (c.kind === "changed" && c.after === "—")).map((c): CommitResult["notSaved"][number] => ({
    kind: "excluded", what: c.what, text: c.before, location: c.location,
    reason: c.kind === "lost" ? `not read from the file (${c.reasons.map((r) => r.code).join(", ")}); left out by the admin in the review`
      : `removed by the admin in the review${c.reasons.length ? ` (${c.reasons.map((r) => r.code).join(", ")})` : ""}`,
  }));
  try {
    // كل الكتابة بوحدة: أي غلط → ولا إشي بينحفظ
    const saved = await prisma.$transaction((tx) => writeCase(tx, x, userId), { maxWait: 15_000, timeout: 60_000 });
    // "Evidence Not Connected" that names an unknown exhibit: the admin left it out above, and that is also why it has
    // no clue. One item, one cause: listed once. (Only this list; what is compared and confirmed does not change.)
    const leftOut = new Set(review.changes.filter((c) => c.kind === "lost" && c.location?.endsWith("> Evidence Not Connected")).map((c) => c.before));
    return { ...saved, notSaved: [...excluded, ...saved.notSaved.filter((n) => !(n.what === NOT_CONNECTED && leftOut.has(n.text)))] };
  } catch (err) {
    if ((err as { code?: string }).code === "P2002")
      // someone saved it a moment ago: the new review says which case it is
      throw new HttpError(409, "A case with this number already exists", "CASE_NUMBER_EXISTS", { ...(await reviewCase(original, sent.extraction)) });
    throw err;
  }
}

type GroundTruth = NonNullable<Extraction["ground_truth"]>;

// الـclue اللي هو هالعنصر لحاله (CL-E04 لـ E-04، CL-POST01 لـ POST-01). إذا مش موجود بنعمله.
// الدليل اللي هو حاوية إله clue وحدة بس: كود الحاوية (DEV-LAPTOP-01)
function clueFor(x: Extraction, extra: Map<string, { key: string; title: string; evidence: string | null }>,
                 kind: "evidence" | "post", key: string): string {
  const box = kind === "evidence" ? x.containers.find((c) => c.evidence === key) : undefined;
  if (box) return box.key;
  const own = x.clue_candidates.find((c) => c.refs.length === 1 && c.refs[0].kind === kind && c.refs[0].key === key);
  if (own) return own.key;
  const id = `${kind}:${key}`;
  const made = extra.get(id);
  if (made) return made.key;
  const taken = new Set([...x.clue_candidates.map((c) => c.key), ...[...extra.values()].map((c) => c.key)]);
  let code = `CL-${key.replace(/-/g, "")}`;
  for (let n = 2; taken.has(code); n++) code = `CL-${key.replace(/-/g, "")}-${n}`;
  const title = kind === "evidence"
    ? x.evidence.find((e) => e.key === key)?.title ?? key
    : `Post by ${x.persons.find((p) => p.key === x.posts.find((q) => q.key === key)?.author)?.name ?? key}`;
  extra.set(id, { key: code, title: title.slice(0, 200), evidence: kind === "evidence" ? key : null });
  return code;
}

// وقت كل حدث = يوم الحادثة + الساعة (Asia/Hebron). إذا الساعة رجعت لورا (23:48 → 00:10) فهو اليوم اللي بعده
function timelineDates(incidentAt: string | null, timeline: GroundTruth["timeline"]): (string | null)[] {
  if (!incidentAt) return timeline.map(() => null);
  const day = dayOf(incidentAt);
  let shift = 0;
  let prev = -1;
  return timeline.map((t) => {
    const [h, mi] = t.time.split(":").map(Number);
    const minutes = h * 60 + mi;
    if (prev >= 0 && minutes < prev) shift++;
    prev = minutes;
    const d = new Date(Date.UTC(day.y, day.m - 1, day.d + shift));
    return toIso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, mi);
  });
}

const NOT_CONNECTED = "evidence not connected to the crime";
async function writeCase(tx: Tx, x: Extraction & { ground_truth: GroundTruth }, userId: bigint): Promise<CommitResult> {
  const g = x.ground_truth;
  // read, but the database has no place for it: said to the admin, never silent
  const notSaved: CommitResult["notSaved"] = [];
  const notStored = (what: string, reason: string, text: string | null = null) => notSaved.push({ kind: "not_stored", what, reason, text, location: null });
  const nameOf = (key: string) => x.persons.find((p) => p.key === key)?.name ?? key;
  for (const c of g.culprits) if (c.charge || c.role)
    notStored(`the role and charge of ${nameOf(c.person)}`, "the solution stores only who is charged", [c.role, c.charge].filter(Boolean).join(" — "));
  for (const e of g.eliminated) notStored(`the elimination of ${nameOf(e.person)}`, "the solution does not store who was eliminated", e.reason || null);
  for (const n of g.not_connected) if (!n.ref) notStored(NOT_CONNECTED, "it names no exhibit, statement or post, so it has no clue", n.text);

  // 1. القضية (draft)
  const { case_id: caseId } = await tx.cases.create({
    data: {
      case_number: x.case.case_number,
      title: x.case.title,
      case_type: x.case.case_type,
      priority: x.case.priority,
      incident_at: date(x.case.incident_at),
      incident_location: x.case.incident_location,
      official_status: x.case.official_status,
      short_description: x.summaries.short_description,
      summary_text: x.summaries.summary_text,
      initial_brief: x.summaries.initial_brief,
      publish_status: "draft",
      created_by: userId,
    },
    select: { case_id: true },
  });

  // 2. الأشخاص (ترتيب الـarray = display_order، من 1). code = P-01 … (v4.7): الصورة P-02.jpg بتلحق الكود مش الترتيب
  const people = await tx.persons.createManyAndReturn({
    data: x.persons.map((p, i) => ({
      case_id: caseId, code: p.key, full_name: p.name, person_role: p.role, status_label: p.status_label,
      relation_to_victim: p.relation_to_victim, age: p.age, occupation: p.occupation, bio: p.bio,
      stated_alibi: p.stated_alibi, is_hidden_initially: p.hidden, display_order: i + 1,
      // the admin's choice, or the default (the victim cannot be interviewed); an older request without the field gets the default
      is_interrogable: interrogableOf(p, x.case.victim),
    })),
    select: { person_id: true, code: true },
  });
  const personId = new Map(people.map((r) => [r.code!, r.person_id]));
  const pid = (key: string) => personId.get(key)!;

  const looks = x.persons.filter((p) => p.appearance);
  if (looks.length) {
    const col = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'persons' AND column_name = 'appearance') AS ok`;
    if (col[0]?.ok) {
      for (const p of looks)
        await tx.$executeRaw`UPDATE persons SET appearance = ${JSON.stringify(p.appearance)}::jsonb WHERE person_id = ${pid(p.key)}`;
    }
  }

  if (x.case.victim)
    await tx.cases.update({ where: { case_id: caseId }, data: { victim_person_id: pid(x.case.victim) } });

  // 3. العلاقات بين الأشخاص
  const connections = await tx.person_connections.createMany({
    data: x.connections.map((c) => ({
      case_id: caseId, person_a_id: pid(c.person_a), person_b_id: pid(c.person_b),
      relation_label: c.label, is_hidden_initially: c.hidden,
    })),
  });

  // 4. الأدلة (description_parts ما بتنحفظ: للأدمن بس). الحاوية تبع كل دليل بتنربط بعد ما تنعمل الـclues (9)
  const evidenceRows = await tx.evidence_items.createManyAndReturn({
    data: x.evidence.map((e, i) => ({
      case_id: caseId, origin_type: "police", code: e.key, media_type: e.media_type, title: e.title,
      description: e.description, source: e.source,
      associated_person_id: e.associated_person ? pid(e.associated_person) : null,
      collected_at: date(e.collected_at), collected_location: e.collected_location,
      is_hidden_initially: e.hidden, display_order: i + 1,
    })),
    select: { evidence_id: true, code: true },
  });
  const evidenceId = new Map(evidenceRows.map((r) => [r.code!, r.evidence_id]));

  // 5. مسرح الجريمة (الصورة بتنرفع بعدين)
  const scenes = await tx.crime_scenes.createMany({
    data: x.scenes.map((s, i) => ({
      case_id: caseId, code: s.key, title: s.title, description: s.description, image_url: null,
      display_order: i + 1, is_hidden_initially: s.hidden,
    })),
  });

  // 6. الإفادات
  const statementRows = await tx.statements.createManyAndReturn({
    data: x.statements.map((s, i) => ({
      case_id: caseId, person_id: pid(s.person), statement_type: s.type, title: s.title,
      statement_text: s.text, recorded_at: date(s.recorded_at), source: s.source,
      display_order: i + 1, is_hidden_initially: s.hidden,
    })),
    select: { statement_id: true, display_order: true },
  });
  const statementId = new Map(statementRows.map((r) => [x.statements[r.display_order - 1].key, r.statement_id]));

  // 7. التقارير والملاحظات
  const reports = await tx.police_reports.createMany({
    data: x.reports.map((r, i) => ({
      case_id: caseId, report_type: r.report_type, title: r.title, author: r.author, source: r.key,
      report_date: date(r.report_date), content: r.content, display_order: i + 1, is_hidden_initially: r.hidden,
    })),
  });
  const observations = await tx.police_observations.createMany({
    data: x.observations.map((o, i) => ({
      case_id: caseId, location: o.location, description: o.description, source: o.source,
      logged_at: date(o.logged_at), related_evidence_id: o.related_evidence ? evidenceId.get(o.related_evidence)! : null,
      display_order: i + 1, is_hidden_initially: o.hidden,
    })),
  });

  // 8. المنشورات + الأشخاص المعمول إلهم tag (ما في display_order، فواحد واحد)
  const postId = new Map<string, bigint>();
  for (const p of x.posts) {
    const row = await tx.social_posts.create({
      data: {
        case_id: caseId, person_id: pid(p.author), platform: p.platform, caption: p.caption,
        posted_at: date(p.posted_at), location: p.location, is_hidden_initially: p.hidden,
        code: p.key,                                    // POST-01 → صورته post_01.jpg (v4.5)
      },
      select: { post_id: true },
    });
    postId.set(p.key, row.post_id);
  }
  const tags = await tx.social_post_tags.createMany({
    data: x.posts.flatMap((p) => [...new Set(p.tagged)].map((t) => ({ post_id: postId.get(p.key)!, person_id: pid(t) }))),
  });

  // 9. الـclues: المقترحة + اللي بيحتاجها الحل (منشور بالخط الزمني، أو object إله دليل بالعلاقات)
  const extra = new Map<string, { key: string; title: string; evidence: string | null }>();
  const timelineClue = g.timeline.map((t) => (t.established_by.kind === "post" ? clueFor(x, extra, "post", t.established_by.key) : null));
  const relationClue = g.relationships.map((r) => (r.to.kind === "object" && r.evidence ? clueFor(x, extra, "evidence", r.evidence) : null));
  // what reveals a character's fact: an exhibit or a post of this file (its clue), or a clue that is already here.
  // The gate checked that it exists, so clueFor never makes a clue for something that is not in the case
  const revealClue = x.characters.map((c) => c.facts.map((f) =>
    !f.revealed_by ? null : f.revealed_by.kind === "clue" ? f.revealed_by.key : clueFor(x, extra, f.revealed_by.kind, f.revealed_by.key)));

  // كل حاوية = clue وحدة: الكود كود الحاوية، والعنوان عنوان الدليل، و evidence_id الدليل نفسه.
  // إذا في clue_candidate بنفس الكود فهي نفس الـclue (أهميتها بتروح لـ solution_clues تحت). باقي الأدلة بدون clue هلأ
  const evidenceTitle = new Map(x.evidence.map((e) => [e.key, e.title]));
  const containerKeys = new Set(x.containers.map((c) => c.key));
  const clueRows = await tx.clues.createManyAndReturn({
    data: [
      ...x.containers.map((c) => ({
        case_id: caseId, code: c.key, title: evidenceTitle.get(c.evidence)!.slice(0, 200),
        description: x.clue_candidates.find((cl) => cl.key === c.key)?.reason ?? null,
        evidence_id: evidenceId.get(c.evidence)!,
      })),
      ...x.clue_candidates.filter((c) => !containerKeys.has(c.key)).map((c) => {
        const ev = c.refs.filter((r) => r.kind === "evidence");          // evidence_id بس إذا في دليل واحد بالزبط
        return { case_id: caseId, code: c.key, title: c.title, description: c.reason,
                 evidence_id: ev.length === 1 ? evidenceId.get(ev[0].key)! : null };
      }),
      ...[...extra.values()].map((c) => ({
        case_id: caseId, code: c.key, title: c.title, description: null,
        evidence_id: c.evidence ? evidenceId.get(c.evidence)! : null,
      })),
    ],
    select: { clue_id: true, code: true },
  });
  const clueId = new Map(clueRows.map((r) => [r.code, r.clue_id]));

  // الأدلة اللي جوّا حاوية (Found In): container_clue_id = clue الحاوية. collected_location بيضل المكان
  let inContainers = 0;
  for (const box of x.containers) {
    const inside = x.evidence.filter((e) => e.found_in === box.evidence).map((e) => e.key);
    if (!inside.length) continue;
    const linked = await tx.evidence_items.updateMany({
      where: { case_id: caseId, code: { in: inside } },
      data: { container_clue_id: clueId.get(box.key)! },
    });
    inContainers += linked.count;
  }

  // 10. الحل (Part C) — اللاعب ما بيشوفه
  await tx.case_solutions.create({ data: { case_id: caseId, solution_narrative: g.narrative } });
  const culprits = await tx.solution_culprits.createMany({
    data: [...new Set(g.culprits.map((c) => c.person))].map((p) => ({ case_id: caseId, person_id: pid(p) })),
  });
  const solutionClues = await tx.solution_clues.createMany({
    data: x.clue_candidates.map((c) => ({ case_id: caseId, clue_id: clueId.get(c.key)!, importance: c.importance })),
  });

  const when = timelineDates(x.case.incident_at, g.timeline);
  const timelineData: Prisma.solution_timelineCreateManyInput[] = [];
  g.timeline.forEach((t, i) => {
    const ref = t.established_by;
    const match =
      ref.kind === "evidence" ? { match_evidence_id: evidenceId.get(ref.key)! } :
      ref.kind === "statement" ? { match_statement_id: statementId.get(ref.key)! } :
      ref.kind === "post" ? { match_clue_id: clueId.get(timelineClue[i]!)! } : null;
    if (!match) {
      notStored(`timeline #${t.seq} "${t.event}"`, `it is established by a ${ref.kind} (${ref.key}); only evidence, statements and posts can be matched`);
      return;
    }
    timelineData.push({ case_id: caseId, seq: t.seq, title: t.event, occurred_at: date(when[i]), ...match });
  });
  const timeline = await tx.solution_timeline.createMany({ data: timelineData });

  const relationshipData: Prisma.solution_relationshipsCreateManyInput[] = [];
  g.relationships.forEach((r, i) => {
    const to = r.to.kind === "person" ? { to_person_id: pid(r.to.key) }
      : relationClue[i] ? { to_clue_id: clueId.get(relationClue[i]!)! } : null;
    if (!to) {
      notStored(`relationship "${nameOf(r.from)} ${r.verb} ${r.to.kind === "object" ? r.to.name : ""}"`,
                "the object has no evidence, so there is nothing to link it to");
      return;
    }
    relationshipData.push({ case_id: caseId, from_person_id: pid(r.from), relation_type: r.verb, ...to });
  });
  const relationships = await tx.solution_relationships.createMany({ data: relationshipData });

  // 11. الشخصيات (Part C، القسم 8) — سرّي: للمقابلات بس، واللاعب ما بيشوفه. نفس أعمدة صفحة Characters
  for (const c of x.characters)
    await tx.persons.update({
      where: { person_id: pid(c.person) },
      data: {
        personality_prompt: c.personality, speaking_style: c.speaking_style,
        voice_name: c.voice_name === null ? null : voiceNamed(c.voice_name),
        // what the sheet says wins over the register's description; what it leaves out stays
        ...(c.appearance && Object.keys(c.appearance).length
          ? { appearance: { ...x.persons.find((p) => p.key === c.person)?.appearance, ...appearanceSchema.parse(c.appearance) } satisfies Appearance } : {}),
      },
    });
  const facts = await tx.character_knowledge.createMany({
    data: x.characters.flatMap((c, i) => c.facts.map((f, j) => {
      const code = revealClue[i][j];
      const clue = code === null ? null : clueId.get(code);
      if (clue === undefined) throw new Error(`Internal error: no clue ${code} for a fact of ${c.person}`);   // rolls everything back
      return { person_id: pid(c.person), fact_text: f.fact, disclosure: f.disclosure, is_truthful: f.truthful, reveal_clue_id: clue };
    })),
  });

  return {
    caseId,
    counts: {
      persons: people.length, person_connections: connections.count, evidence_items: evidenceRows.length,
      containers: x.containers.length, evidence_in_containers: inContainers,
      crime_scenes: scenes.count, statements: statementRows.length, police_reports: reports.count,
      police_observations: observations.count, social_posts: postId.size, social_post_tags: tags.count,
      clues: clueRows.length, case_solutions: 1, solution_culprits: culprits.count,
      solution_clues: solutionClues.count, solution_timeline: timeline.count, solution_relationships: relationships.count,
      character_sheets: x.characters.length, character_knowledge: facts.count,
    },
    notSaved,
  };
}

// ---------- publish ----------
export interface PublishIssue { code: string; message: string; kind?: string; id?: string; item_code?: string | null; chain?: string[] }

/* Everything that must hold before players get the case. Read only; run with the publish transaction
   (case row locked) or a read-only snapshot (publish-check). Errors block the publish, warnings do not.
   The messages name hidden things: they go to the admin routes only. */
export async function publishReport(db: Tx, caseId: bigint): Promise<{ problems: PublishIssue[]; warnings: PublishIssue[] }> {
  const found = await db.cases.findUnique({
    where: { case_id: caseId },
    select: {
      crime_scenes: { where: { image_url: null }, select: { title: true } },
      // دليل صورة أو فيديو بدون ملف
      evidence_items: { where: { origin_type: "police", media_type: { in: ["image", "video"] }, file_url: null }, select: { code: true, title: true, media_type: true } },
      case_solutions: { select: { _count: { select: { solution_culprits: true, solution_timeline: true, solution_clues: { where: { importance: "critical" } } } } } },
    },
  });
  if (!found) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  const problems: PublishIssue[] = [
    ...found.crime_scenes.map((s) => ({ code: "SCENE_WITHOUT_IMAGE", message: `scene ${s.title} has no image` })),
    ...found.evidence_items.map((e) => ({ code: "EVIDENCE_WITHOUT_FILE", message: `evidence ${e.code} ${e.title} has no ${e.media_type === "video" ? "video" : "image"}` })),
  ];
  const sol = found.case_solutions;
  if (!sol) problems.push({ code: "NO_SOLUTION", message: "the case has no solution" });
  else {
    if (!sol._count.solution_culprits) problems.push({ code: "NO_CULPRIT", message: "the solution has no culprit" });
    if (!sol._count.solution_timeline) problems.push({ code: "NO_SOLUTION_TIMELINE", message: "the solution timeline is empty" });
    // the final conclusion is scored against it: without one, two findings about nothing would be full evidence
    if (!sol._count.solution_clues) problems.push({ code: "NO_CRITICAL_CLUE", message: "the solution has no critical evidence, so a conclusion could not be scored" });
  }

  // كل نظام كاميرات (CCTV-) فيه فيديو واحد على الأقل، وإلا ما في إشي يشوفه اللاعب.
  // (SQL مش _count: اسم العلاقة أطول من 63 حرف، و Postgres بيقص الـalias تبع Prisma)
  const emptyCctv = await db.$queryRaw<{ code: string }[]>`
    SELECT c.code FROM clues c
     WHERE c.case_id = ${caseId} AND c.code LIKE 'CCTV-%'
       AND NOT EXISTS (SELECT 1 FROM evidence_items e WHERE e.container_clue_id = c.clue_id AND e.media_type = 'video')
     ORDER BY c.code`;
  for (const c of emptyCctv) problems.push({ code: "CCTV_WITHOUT_VIDEO", message: `CCTV ${c.code} has no video in it` });

  // Step 3.5: can the player reach every Part B item, every container file, every critical clue?
  const reach = await checkReachability(db, caseId);
  return { problems: [...problems, ...reach.problems], warnings: reach.warnings };
}

/* one transaction under the case lock (withDraftCase): the checks see the case exactly as it is
   published, and no admin change can land between the checks and the publish */
export async function publishCase(caseId: bigint) {
  return withDraftCase(caseId, async (tx) => {
    const { problems, warnings } = await publishReport(tx, caseId);
    if (problems.length)
      throw new HttpError(422, "The case cannot be published yet", "NOT_PUBLISHABLE",
        { problems: problems.map((p) => p.message), details: problems, warnings });

    await lockLooks(tx, caseId);
    // v4.10: the database lets a draft become published only in a transaction that says it passed these checks
    await tx.$executeRaw`SELECT set_config('qadiya.publish_checked', ${String(caseId)}, true)`;
    const done = await tx.cases.updateMany({ where: { case_id: caseId, publish_status: "draft" }, data: { publish_status: "published", updated_at: new Date() } });
    if (done.count !== 1) throw new HttpError(409, "Only a draft case can be published", "NOT_A_DRAFT");
    return { caseId, publish_status: "published", warnings };
  }, "The case");
}

/** The same checks without publishing (admin only): a read-only snapshot of the case. */
export async function publishCheck(caseId: bigint) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");        // it can never write, whatever it calls
    const c = await tx.cases.findUnique({ where: { case_id: caseId }, select: { publish_status: true } });
    if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
    const { problems, warnings } = await publishReport(tx, caseId);
    return { case_id: String(caseId), publish_status: c.publish_status, ready: problems.length === 0, problems, warnings };
  }, { isolationLevel: "RepeatableRead", timeout: 30_000 });
}

// ---------- delete (draft بس) ----------
export async function deleteDraft(caseId: bigint) {
  // under the case lock: a publish at the same moment either waits (and finds nothing) or wins (and this is 409)
  const files = await withDraftCase(caseId, async (tx) => {
    const urls = await mediaUrlsOf(caseId, tx);
    await tx.cases.delete({ where: { case_id: caseId } });
    return urls;
  }, "The case");
  await removeUnreferenced(files);                      // صورها وفيديوهاتها، إلا اللي لسا إلها استعمال
}
