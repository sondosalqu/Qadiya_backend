import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { extractCase } from "../importer/extract.js";
import { DocxReadError } from "../importer/read-docx.js";
import { extractionSchema, importReadyExtractionSchema, interrogableOf, rejectedCharacterSchema, type Extraction } from "../importer/schema.js";
import { dayOf, toIso } from "../importer/util/dates.js";
import type { Prisma } from "../generated/prisma/client.js";
import { mediaUrlsOf } from "./case-media.service.js";
import { withDraftCase } from "./draft-guard.service.js";
import { removeUnreferenced } from "./file-refs.service.js";
import { checkReachability } from "./reachability.service.js";
import { appearanceSchema, VOICE_NAMES, type Appearance } from "../validators/knowledge.validator.js";

/* =====================================================================
   استيراد قضية من ملف Word (للأدمن)
     preview   → بيقرا الملف وبيرجّع الناتج + المشاكل      (ما بيكتب إشي)
     validate  → بيفحص الـJSON بعد تعديل الأدمن             (ما بيكتب إشي)
     commit    → بيكتب كل إشي بـ transaction وحدة كـ draft
     publish   → بيتأكد إنها كاملة وبيخليها published
   ===================================================================== */

export interface Problem {
  level: "error" | "warning";
  code: string;
  message: string;
  location: string | null;         // مكانها بملف الورد ("A6 > Post by: X")
  path: string | null;             // مكانها بالـJSON ("persons.2.name")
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

async function caseNumberExists(caseNumber: unknown): Promise<boolean> {
  if (typeof caseNumber !== "string" || !caseNumber) return false;
  return !!(await prisma.cases.findUnique({ where: { case_number: caseNumber }, select: { case_id: true } }));
}

// كل مشاكل الـJSON: مشاكل القراءة + قواعد الاستيراد + حدود الداتابيس + رقم القضية
export async function problemsOf(x: unknown): Promise<{ ready: boolean; problems: Problem[] }> {
  const problems: Problem[] = [];
  const body = (x ?? {}) as Partial<Extraction>;

  if (Array.isArray(body.issues))
    for (const i of body.issues) problems.push({ level: i.level, code: i.code, message: i.message, location: i.location ?? null, path: null });

  const rejected = rejectedProblems(body.characters_rejected);
  problems.push(...rejected);

  const gate = importReadyExtractionSchema.safeParse(x);
  if (!gate.success)
    for (const i of gate.error.issues) {
      if (i.path[0] === "issues") continue;           // الأخطاء نفسها مكتوبة فوق
      if (i.path[0] === "characters_rejected" && i.path.length === 2 && rejected.length) continue;   // the reasons are above
      problems.push({ level: "error", code: "SCHEMA", message: i.message, location: null, path: i.path.join(".") });
    }

  const shape = extractionSchema.safeParse(x);
  if (shape.success) problems.push(...lengthProblems(shape.data), ...victimProblems(shape.data), ...characterProblems(shape.data));

  if (await caseNumberExists(body.case?.case_number))
    problems.push({ level: "error", code: "CASE_NUMBER_EXISTS", message: `A case numbered ${body.case!.case_number} already exists.`, location: null, path: "case.case_number" });

  return { ready: !problems.some((p) => p.level === "error"), problems };
}

// ---------- preview ----------
export async function previewCase(file: Buffer) {
  let extraction: Extraction;
  try {
    extraction = await extractCase(file);
  } catch (err) {
    if (err instanceof DocxReadError) throw new HttpError(400, err.message, err.code);
    throw err;
  }
  return { extraction, ...(await problemsOf(extraction)) };
}

// ---------- commit ----------
export interface CommitResult {
  caseId: bigint;
  counts: Record<string, number>;
  notSaved: { what: string; reason: string }[];
}

export async function commitCase(body: unknown, userId: bigint): Promise<CommitResult> {
  // ممنوع نثق بالـclient: نفس الفحص كامل كمان مرة
  const { problems } = await problemsOf(body);
  const errors = problems.filter((p) => p.level === "error");
  if (errors.some((p) => p.code === "CASE_NUMBER_EXISTS"))
    throw new HttpError(409, "A case with this number already exists", "CASE_NUMBER_EXISTS", { problems });
  if (errors.length) throw new HttpError(422, "The case is not ready to be saved", "NOT_READY", { problems });

  const x = importReadyExtractionSchema.parse(body);
  try {
    // كل الكتابة بوحدة: أي غلط → ولا إشي بينحفظ
    return await prisma.$transaction((tx) => writeCase(tx, x, userId), { maxWait: 15_000, timeout: 60_000 });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002")
      throw new HttpError(409, "A case with this number already exists", "CASE_NUMBER_EXISTS");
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

async function writeCase(tx: Tx, x: Extraction & { ground_truth: GroundTruth }, userId: bigint): Promise<CommitResult> {
  // what the admin removed from the character sheets on purpose: never saved, never silent
  const notSaved: CommitResult["notSaved"] = x.characters_rejected.map((r) => ({
    what: `Character sheets: ${r.original.replace(/\s*\n\s*/g, " · ").slice(0, 300)}`,
    reason: `removed by the admin in the review (${r.reasons.map((q) => q.code).join(", ")})`,
  }));
  const g = x.ground_truth;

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
      notSaved.push({ what: `timeline #${t.seq} "${t.event}"`, reason: `it is established by a ${ref.kind} (${ref.key}); only evidence, statements and posts can be matched` });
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
      notSaved.push({ what: `relationship "${x.persons.find((p) => p.key === r.from)?.name} ${r.verb} ${r.to.kind === "object" ? r.to.name : ""}"`,
                      reason: "the object has no evidence, so there is nothing to link it to" });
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
        ...(c.appearance && Object.keys(c.appearance).length ? { appearance: appearanceSchema.parse(c.appearance) satisfies Appearance } : {}),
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
      case_solutions: { select: { _count: { select: { solution_culprits: true, solution_timeline: true } } } },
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
