import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { extractCase } from "../importer/extract.js";
import { DocxReadError } from "../importer/read-docx.js";
import { extractionSchema, importReadyExtractionSchema, interrogableOf, type Extraction } from "../importer/schema.js";
import { dayOf, toIso } from "../importer/util/dates.js";
import type { Prisma } from "../generated/prisma/client.js";
import { mediaUrlsOf } from "./case-media.service.js";
import { withDraftCase } from "./draft-guard.service.js";
import { removeUnreferenced } from "./file-refs.service.js";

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

  const gate = importReadyExtractionSchema.safeParse(x);
  if (!gate.success)
    for (const i of gate.error.issues) {
      if (i.path[0] === "issues") continue;           // الأخطاء نفسها مكتوبة فوق
      problems.push({ level: "error", code: "SCHEMA", message: i.message, location: null, path: i.path.join(".") });
    }

  const shape = extractionSchema.safeParse(x);
  if (shape.success) problems.push(...lengthProblems(shape.data), ...victimProblems(shape.data));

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
  const notSaved: CommitResult["notSaved"] = [];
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

  return {
    caseId,
    counts: {
      persons: people.length, person_connections: connections.count, evidence_items: evidenceRows.length,
      containers: x.containers.length, evidence_in_containers: inContainers,
      crime_scenes: scenes.count, statements: statementRows.length, police_reports: reports.count,
      police_observations: observations.count, social_posts: postId.size, social_post_tags: tags.count,
      clues: clueRows.length, case_solutions: 1, solution_culprits: culprits.count,
      solution_clues: solutionClues.count, solution_timeline: timeline.count, solution_relationships: relationships.count,
    },
    notSaved,
  };
}

// ---------- publish ----------
export async function publishCase(caseId: bigint) {
  const found = await prisma.cases.findUnique({
    where: { case_id: caseId },
    select: {
      publish_status: true,
      crime_scenes: { where: { image_url: null }, select: { title: true } },
      // دليل صورة أو فيديو بدون ملف
      evidence_items: { where: { origin_type: "police", media_type: { in: ["image", "video"] }, file_url: null }, select: { code: true, title: true, media_type: true } },
      case_solutions: { select: { _count: { select: { solution_culprits: true, solution_timeline: true } } } },
    },
  });
  if (!found) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  if (found.publish_status !== "draft") throw new HttpError(409, "Only a draft case can be published", "NOT_A_DRAFT");

  const problems: string[] = [
    ...found.crime_scenes.map((s) => `scene ${s.title} has no image`),
    ...found.evidence_items.map((e) => `evidence ${e.code} ${e.title} has no ${e.media_type === "video" ? "video" : "image"}`),
  ];
  const sol = found.case_solutions;
  if (!sol) problems.push("the case has no solution");
  else {
    if (!sol._count.solution_culprits) problems.push("the solution has no culprit");
    if (!sol._count.solution_timeline) problems.push("the solution timeline is empty");
  }

  // كل نظام كاميرات (CCTV-) فيه فيديو واحد على الأقل، وإلا ما في إشي يشوفه اللاعب.
  // (SQL مش _count: اسم العلاقة أطول من 63 حرف، و Postgres بيقص الـalias تبع Prisma)
  const emptyCctv = await prisma.$queryRaw<{ code: string }[]>`
    SELECT c.code FROM clues c
     WHERE c.case_id = ${caseId} AND c.code LIKE 'CCTV-%'
       AND NOT EXISTS (SELECT 1 FROM evidence_items e WHERE e.container_clue_id = c.clue_id AND e.media_type = 'video')
     ORDER BY c.code`;
  for (const c of emptyCctv) problems.push(`CCTV ${c.code} has no video in it`);

  const warnings = await publishWarnings(caseId);
  if (problems.length) throw new HttpError(422, "The case cannot be published yet", "NOT_PUBLISHABLE", { problems, warnings });

  await prisma.cases.update({ where: { case_id: caseId }, data: { publish_status: "published", updated_at: new Date() } });
  return { caseId, publish_status: "published", warnings };
}

export interface PublishWarning { code: string; message: string }

/* تحذيرات بس، مش أخطاء: خطوة المستطيلات وخطوة قواعد الـunlock لسا مش مبنيين، ولو كانوا
   أخطاء ما كنا رح نقدر ننشر ولا قضية. بيصيروا أخطاء لما تنبني الخطوتين (docs/TODO.md) */
async function publishWarnings(caseId: bigint): Promise<PublishWarning[]> {
  // كل حاوية إلها منطقة على مشهد جريمة (المكان اللي اللاعب بيلاقيها فيه)
  const noRegion = await prisma.$queryRaw<{ code: string; evidence: string | null }[]>`
    SELECT c.code, e.code AS evidence
      FROM clues c LEFT JOIN evidence_items e ON e.evidence_id = c.evidence_id
     WHERE c.case_id = ${caseId} AND c.code ~ '^(DEV|DOC|BOOK|CCTV)-'
       AND NOT EXISTS (SELECT 1 FROM image_regions r
                        WHERE r.case_id = c.case_id AND r.scene_id IS NOT NULL
                          AND (r.clue_id = c.clue_id OR (c.evidence_id IS NOT NULL AND r.linked_evidence_id = c.evidence_id)))
     ORDER BY c.code`;

  // كل إشي مخفي (Part B) إله قاعدة unlock بتكشفه، وإلا ما رح يبيّن للاعب أبداً
  const hidden = await prisma.$queryRaw<{ kind: string; label: string }[]>`
    SELECT 'person' AS kind, coalesce(p.code, p.full_name) AS label FROM persons p
     WHERE p.case_id = ${caseId} AND p.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_person_id = p.person_id)
    UNION ALL
    SELECT 'evidence', e.code FROM evidence_items e
     WHERE e.case_id = ${caseId} AND e.origin_type = 'police' AND e.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_evidence_id = e.evidence_id)
    UNION ALL
    SELECT 'statement', coalesce(s.title, 'statement #' || s.display_order) FROM statements s
     WHERE s.case_id = ${caseId} AND s.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_statement_id = s.statement_id)
    UNION ALL
    SELECT 'report', coalesce(r.source, r.title) FROM police_reports r
     WHERE r.case_id = ${caseId} AND r.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_report_id = r.report_id)
    UNION ALL
    SELECT 'observation', left(o.description, 60) FROM police_observations o
     WHERE o.case_id = ${caseId} AND o.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_observation_id = o.observation_id)
    UNION ALL
    SELECT 'post', coalesce(sp.code, 'post #' || sp.post_id) FROM social_posts sp
     WHERE sp.case_id = ${caseId} AND sp.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_post_id = sp.post_id)
    UNION ALL
    SELECT 'scene', coalesce(cs.code, cs.title) FROM crime_scenes cs
     WHERE cs.case_id = ${caseId} AND cs.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_scene_id = cs.scene_id)
    UNION ALL
    SELECT 'connection', pc.relation_label FROM person_connections pc
     WHERE pc.case_id = ${caseId} AND pc.is_hidden_initially AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_connection_id = pc.connection_id)`;

  return [
    ...noRegion.map((r) => ({ code: "CONTAINER_WITHOUT_REGION",
      message: `container ${r.code}${r.evidence ? ` (${r.evidence})` : ""} has no region on a crime scene` })),
    ...hidden.map((h) => ({ code: "HIDDEN_WITHOUT_UNLOCK_RULE", message: `hidden ${h.kind} ${h.label} has no unlock rule that reveals it` })),
  ];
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
