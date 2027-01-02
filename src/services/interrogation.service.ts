import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";
import { requirePlayerProgress, visiblePersons, visibleStatements, type PlayerScope } from "./player-access.service.js";
import { fileUrl } from "./case-file.service.js";
import { messagesForUnlocks } from "./notification.service.js";
import { generateJson } from "./gemini.service.js";
import { looksOf } from "./character-look.service.js";
import { voiceForPerson } from "./interview-voice.service.js";
import {
  MOODS,
  type Mood,
  buildInterviewPrompt,
  parseInterviewReply,
  replySchema,
  type Disclosure,
  type PromptConfrontation,
  type PromptMessage,
} from "./interrogation.prompt.js";

const HISTORY_LIMIT = 16;

type Sender = PromptMessage["sender_type"];
type Db = Prisma.TransactionClient;

const busySessions = new Set<string>();
const moodMemory = new Map<string, Mood>();
const columnCache = new Map<string, Promise<boolean>>();

function hasColumn(table: string, column: string) {
  const key = `${table}.${column}`;
  let job = columnCache.get(key);
  if (!job) {
    job = prisma
      .$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}
        ) AS ok`
      .then((r) => !!r[0]?.ok)
      .catch(() => false);
    columnCache.set(key, job);
  }
  return job;
}

async function withSessionTurn<T>(sessionId: bigint, work: () => Promise<T>): Promise<T> {
  const key = sessionId.toString();
  if (busySessions.has(key)) {
    throw new HttpError(409, "Wait for the answer before asking again", "INTERVIEW_BUSY");
  }
  busySessions.add(key);
  try {
    return await work();
  } finally {
    busySessions.delete(key);
  }
}

async function lockSessionTurn(tx: Db, sessionId: bigint, seen: Date | null) {
  const rows = await tx.$queryRaw<{ last_message_at: Date | null }[]>`
    SELECT last_message_at FROM interview_sessions WHERE session_id = ${sessionId} FOR UPDATE`;
  const now = rows[0]?.last_message_at ?? null;
  if ((now?.getTime() ?? null) !== (seen?.getTime() ?? null)) {
    throw new HttpError(409, "The interview changed. Try again.", "INTERVIEW_CHANGED");
  }
}

async function saveMood(tx: Db, messageId: bigint, mood: Mood) {
  moodMemory.set(messageId.toString(), mood);
  if (await hasColumn("interview_messages", "mood")) {
    await tx.$executeRaw`UPDATE interview_messages SET mood = ${mood} WHERE message_id = ${messageId}`;
  }
}

async function moodsFor(messageIds: bigint[]) {
  const out = new Map<string, Mood>();
  if (messageIds.length && (await hasColumn("interview_messages", "mood"))) {
    const rows = await prisma.$queryRaw<{ id: bigint; mood: string | null }[]>`
      SELECT message_id AS id, to_jsonb(m) ->> 'mood' AS mood
      FROM interview_messages m WHERE message_id = ANY(${messageIds})`;
    for (const r of rows) {
      if (r.mood && (MOODS as readonly string[]).includes(r.mood)) out.set(r.id.toString(), r.mood as Mood);
    }
  }
  for (const id of messageIds) {
    const k = id.toString();
    if (!out.has(k) && moodMemory.has(k)) out.set(k, moodMemory.get(k)!);
  }
  return out;
}

async function personAppearance(caseId: bigint, personId: bigint) {
  return (await looksOf(prisma, caseId)).get(personId.toString())?.look ?? null;
}

async function loadPerson(scope: PlayerScope, personId: bigint) {
  const person = await prisma.persons.findFirst({
    where: { AND: [visiblePersons(scope), { person_id: personId }] },
  });
  if (!person) throw new HttpError(404, "Person not found", "PERSON_NOT_FOUND");
  if (!person.is_interrogable) throw new HttpError(409, "This person can't be interviewed", "NOT_INTERROGABLE");
  return person;
}

async function loadSession(progressId: bigint, personId: bigint) {
  return prisma.interview_sessions.findUnique({
    where: { progress_id_person_id: { progress_id: progressId, person_id: personId } },
    select: { session_id: true, started_at: true, last_message_at: true },
  });
}

async function requireSession(progressId: bigint, personId: bigint) {
  const session = await loadSession(progressId, personId);
  if (!session) throw new HttpError(409, "Start the interview first", "INTERVIEW_NOT_STARTED");
  return session;
}

async function revealedFor(progressId: bigint, knowledgeIds: bigint[]) {
  if (knowledgeIds.length === 0) return new Set<bigint>();
  const rows = await prisma.progress_revealed_facts.findMany({
    where: { progress_id: progressId, knowledge_id: { in: knowledgeIds } },
    select: { knowledge_id: true },
  });
  return new Set(rows.map((r) => r.knowledge_id));
}

async function spend(
  db: Db,
  progressId: bigint,
  action: "start_interview" | "confront",
  key: string,
  description: string,
) {
  try {
    const rows = await db.$queryRaw<{ points_after: number }[]>`
      SELECT qd_spend_points(${progressId}, ${action}, ${key}, ${description.slice(0, 255)})::int AS points_after`;
    return rows[0].points_after;
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("not enough points")) {
      throw new HttpError(402, "You don't have enough points", "NOT_ENOUGH_POINTS");
    }
    throw err;
  }
}

async function alreadyPaid(progressId: bigint, key: string) {
  const row = await prisma.progress_activity.findUnique({
    where: { progress_id_idempotency_key: { progress_id: progressId, idempotency_key: key } },
    select: { activity_id: true },
  });
  return !!row;
}

const startKey = (personId: bigint) => `start_interview:${personId}`;

/** the whole price of this answer: what is still unpaid of it must be there before the AI is asked */
async function requirePoints(progressId: bigint, items: { cost: number; key: string }[]) {
  const unpaid = await Promise.all(items.map(async (i) => (i.cost > 0 && !(await alreadyPaid(progressId, i.key)) ? i.cost : 0)));
  const cost = unpaid.reduce((a, b) => a + b, 0);
  if (cost <= 0) return;
  const p = await prisma.case_progress.findUnique({
    where: { progress_id: progressId },
    select: { points_remaining: true },
  });
  if (!p || p.points_remaining < cost) {
    throw new HttpError(402, "You don't have enough points", "NOT_ENOUGH_POINTS");
  }
}

/** The interview is charged once, in the transaction that saves its first answer: no answer, no points.
    The key is the one sessions were charged with before, so a room paid for already stays paid. */
async function chargeInterview(tx: Db, progressId: bigint, person: { person_id: bigint; full_name: string }) {
  await spend(tx, progressId, "start_interview", startKey(person.person_id), `Interview with ${person.full_name}`);
}

/** people whose interview is already paid for (their questions are free from now on) */
async function paidPeople(progressId: bigint, personIds: bigint[]) {
  const rows = await prisma.progress_activity.findMany({
    where: { progress_id: progressId, idempotency_key: { in: personIds.map(startKey) } },
    select: { idempotency_key: true },
  });
  return new Set(rows.map((r) => r.idempotency_key));
}

async function pointsNow(db: Db, progressId: bigint) {
  const p = await db.case_progress.findUniqueOrThrow({ where: { progress_id: progressId }, select: { points_remaining: true } });
  return p.points_remaining;
}

function messageDto(
  m: {
    message_id: bigint;
    sender_type: string;
    message_type: string;
    message_text: string;
    confront_finding_id: bigint | null;
    created_at: Date;
  },
  mood: Mood | null = null,
) {
  return {
    message_id: m.message_id.toString(),
    sender_type: m.sender_type as Sender,
    message_type: m.message_type as "normal" | "confrontation",
    message_text: m.message_text,
    confront_finding_id: m.confront_finding_id?.toString() ?? null,
    created_at: m.created_at.toISOString(),
    mood: m.sender_type === "person" ? mood : null,
  };
}

async function promptContext(scope: PlayerScope, person: Awaited<ReturnType<typeof loadPerson>>, sessionId: bigint | null) {
  const [caseRow, statements, facts, history] = await Promise.all([
    prisma.cases.findUnique({ where: { case_id: scope.caseId }, select: { title: true } }),
    prisma.statements.findMany({
      where: { AND: [visibleStatements(scope), { person_id: person.person_id }] },
      orderBy: [{ display_order: "asc" }, { statement_id: "asc" }],
      select: { title: true, statement_text: true, recorded_at: true },
    }),
    prisma.character_knowledge.findMany({
      where: { person_id: person.person_id },
      orderBy: { knowledge_id: "asc" },
      select: { knowledge_id: true, fact_text: true, disclosure: true, is_truthful: true, reveal_clue_id: true },
    }),
    sessionId
      ? prisma.interview_messages.findMany({
          where: { session_id: sessionId },
          orderBy: [{ created_at: "desc" }, { message_id: "desc" }],
          take: HISTORY_LIMIT,
          select: { sender_type: true, message_text: true },
        })
      : Promise.resolve([]),
  ]);

  const revealed = await revealedFor(
    scope.progressId,
    facts.map((f) => f.knowledge_id),
  );

  return {
    caseTitle: caseRow?.title ?? "the case",
    statements,
    facts: facts.map((f) => ({ ...f, disclosure: f.disclosure as Disclosure })),
    revealed,
    history: history.reverse().map((m) => ({ sender_type: m.sender_type as Sender, message_text: m.message_text })),
  };
}

function promptPerson(p: Awaited<ReturnType<typeof loadPerson>>) {
  return {
    full_name: p.full_name,
    age: p.age,
    occupation: p.occupation,
    relation_to_victim: p.relation_to_victim,
    status_label: p.status_label,
    bio: p.bio,
    stated_alibi: p.stated_alibi,
    personality_prompt: p.personality_prompt,
    speaking_style: p.speaking_style,
  };
}

async function askGemini(input: Parameters<typeof buildInterviewPrompt>[0]) {
  const prompt = buildInterviewPrompt(input);
  const raw = await generateJson<{ reply?: unknown; mood?: unknown; used_fact_ids?: unknown }>({
    system: prompt.system,
    turns: prompt.turns,
    schema: replySchema,
  });
  return parseInterviewReply(raw, prompt.idMap, prompt.hasSecrets);
}

export async function listInterviews(userId: bigint, caseId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);
  const [caseRow, people] = await Promise.all([
    prisma.cases.findUnique({
      where: { case_id: caseId },
      select: { cost_start_interview: true, cost_confront: true },
    }),
    prisma.persons.findMany({
      where: { AND: [visiblePersons(scope), { is_interrogable: true }] },
      orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
      select: {
        person_id: true,
        code: true,
        full_name: true,
        photo_url: true,
        status_label: true,
        interview_sessions: {
          where: { progress_id: scope.progressId },
          select: { session_id: true, last_message_at: true, _count: { select: { interview_messages: true } } },
        },
      },
    }),
  ]);

  const paid = await paidPeople(scope.progressId, people.map((p) => p.person_id));
  return {
    cost_start_interview: caseRow?.cost_start_interview ?? 0,
    cost_confront: caseRow?.cost_confront ?? 0,
    people: people.map((p) => {
      const s = p.interview_sessions[0];
      return {
        person_id: p.person_id.toString(),
        code: p.code,
        full_name: p.full_name,
        photo_url: fileUrl(p.photo_url),
        status_label: p.status_label,
        started: !!s,
        paid: paid.has(startKey(p.person_id)),
        message_count: s?._count.interview_messages ?? 0,
        last_message_at: s?.last_message_at?.toISOString() ?? null,
      };
    }),
  };
}

export async function getInterview(userId: bigint, caseId: bigint, personId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);
  const person = await loadPerson(scope, personId);
  const session = await loadSession(scope.progressId, person.person_id);

  const [messages, revealed, findings] = await Promise.all([
    session
      ? prisma.interview_messages.findMany({
          where: { session_id: session.session_id },
          orderBy: [{ created_at: "asc" }, { message_id: "asc" }],
        })
      : Promise.resolve([]),
    prisma.progress_revealed_facts.findMany({
      where: { progress_id: scope.progressId, character_knowledge: { person_id: person.person_id } },
      orderBy: { revealed_at: "asc" },
      select: { knowledge_id: true, character_knowledge: { select: { fact_text: true } } },
    }),
    prisma.findings.findMany({
      where: { progress_id: scope.progressId },
      orderBy: { evidence_id: "asc" },
      select: {
        evidence_id: true,
        display_code: true,
        crop_url: true,
        evidence_items_findings_evidence_id_progress_idToevidence_items: {
          select: { title: true, file_url: true, thumbnail_url: true },
        },
      },
    }),
  ]);

  const paid = await paidPeople(scope.progressId, [person.person_id]);
  const [moods, appearance, voice] = await Promise.all([
    moodsFor(messages.filter((m) => m.sender_type === "person").map((m) => m.message_id)),
    personAppearance(caseId, person.person_id),
    voiceForPerson(person.person_id),
  ]);

  return {
    person: {
      person_id: person.person_id.toString(),
      full_name: person.full_name,
      photo_url: fileUrl(person.photo_url),
      status_label: person.status_label,
      age: person.age,
      appearance,
      voice_name: voice.voice,
      voice_gender: voice.gender,
    },
    started: !!session,
    paid: paid.size > 0,
    messages: messages.map((m) => messageDto(m, moods.get(m.message_id.toString()) ?? null)),
    revealed: revealed.map((r) => ({ knowledge_id: r.knowledge_id.toString(), fact_text: r.character_knowledge.fact_text })),
    evidence: findings.map((f) => {
      const item = f.evidence_items_findings_evidence_id_progress_idToevidence_items;
      return {
        finding_id: f.evidence_id.toString(),
        display_code: f.display_code,
        title: item.title,
        image_url: fileUrl(f.crop_url ?? item.thumbnail_url ?? item.file_url),
      };
    }),
  };
}

export async function startInterview(userId: bigint, caseId: bigint, personId: bigint) {
  const scope = await requirePlayerProgress(userId, caseId);
  const person = await loadPerson(scope, personId);
  const price = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { cost_start_interview: true } });
  // opening the room takes nothing, but it is not opened for a player who could not pay for the first answer
  if (!(await loadSession(scope.progressId, person.person_id))) {
    await requirePoints(scope.progressId, [{ cost: price?.cost_start_interview ?? 0, key: startKey(person.person_id) }]);
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.interview_sessions.findUnique({
      where: { progress_id_person_id: { progress_id: scope.progressId, person_id: person.person_id } },
      select: { session_id: true },
    });
    const session =
      existing ??
      (await tx.interview_sessions.upsert({
        where: { progress_id_person_id: { progress_id: scope.progressId, person_id: person.person_id } },
        create: { progress_id: scope.progressId, person_id: person.person_id },
        update: {},
        select: { session_id: true },
      }));
    return {
      session_id: session.session_id.toString(),
      already_started: !!existing,
      points_remaining: await pointsNow(tx, scope.progressId),
    };
  });
}

function knownFact(f: { disclosure: Disclosure; is_truthful: boolean }) {
  return f.is_truthful && f.disclosure !== "never";
}

export async function ask(userId: bigint, caseId: bigint, personId: bigint, text: string) {
  const scope = await requirePlayerProgress(userId, caseId);
  const person = await loadPerson(scope, personId);
  const session = await requireSession(scope.progressId, person.person_id);
  const price = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { cost_start_interview: true } });
  await requirePoints(scope.progressId, [{ cost: price?.cost_start_interview ?? 0, key: startKey(person.person_id) }]);

  return withSessionTurn(session.session_id, async () => {
    const ctx = await promptContext(scope, person, session.session_id);
    const out = await askGemini({
      caseTitle: ctx.caseTitle,
      person: promptPerson(person),
      statements: ctx.statements,
      facts: ctx.facts,
      revealed: ctx.revealed,
      history: ctx.history,
      question: text,
    });

    const freeIds = new Set(
      ctx.facts.filter((f) => f.disclosure === "free" && knownFact(f)).map((f) => f.knowledge_id),
    );
    const newlyRevealed = out.usedKnowledgeIds.filter((id) => freeIds.has(id) && !ctx.revealed.has(id));

    const saved = await prisma.$transaction(async (tx) => {
      await lockSessionTurn(tx, session.session_id, session.last_message_at);
      await chargeInterview(tx, scope.progressId, person);
      const question = await tx.interview_messages.create({
        data: { session_id: session.session_id, sender_type: "investigator", message_text: text },
      });
      const reply = await tx.interview_messages.create({
        data: { session_id: session.session_id, sender_type: "person", message_text: out.reply },
      });
      await saveMood(tx, reply.message_id, out.mood);
      if (newlyRevealed.length) {
        await tx.progress_revealed_facts.createMany({
          data: newlyRevealed.map((id) => ({
            progress_id: scope.progressId,
            knowledge_id: id,
            message_id: reply.message_id,
          })),
          skipDuplicates: true,
        });
      }
      await tx.interview_sessions.update({
        where: { session_id: session.session_id },
        data: { last_message_at: reply.created_at },
      });
      return { question, reply, pointsRemaining: await pointsNow(tx, scope.progressId) };
    });

    return {
      messages: [messageDto(saved.question), messageDto(saved.reply, out.mood)],
      reply: out.reply,
      mood: out.mood,
      revealed: ctx.facts
        .filter((f) => newlyRevealed.includes(f.knowledge_id))
        .map((f) => ({ knowledge_id: f.knowledge_id.toString(), fact_text: f.fact_text })),
      points_remaining: saved.pointsRemaining,
      notifications: [] as string[],
    };
  });
}

export async function confront(userId: bigint, caseId: bigint, personId: bigint, findingId: bigint, text: string) {
  const scope = await requirePlayerProgress(userId, caseId);
  const person = await loadPerson(scope, personId);
  const session = await requireSession(scope.progressId, person.person_id);

  const finding = await prisma.findings.findFirst({
    where: { evidence_id: findingId, progress_id: scope.progressId },
    select: {
      evidence_id: true,
      display_code: true,
      clue_id: true,
      evidence_items_findings_evidence_id_progress_idToevidence_items: { select: { title: true, description: true } },
    },
  });
  if (!finding) throw new HttpError(404, "Evidence not found", "FINDING_NOT_FOUND");
  const evidence = finding.evidence_items_findings_evidence_id_progress_idToevidence_items;

  const caseRow = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { cost_start_interview: true, cost_confront: true } });
  const payKey = `confront:${person.person_id}:${finding.evidence_id}`;
  await requirePoints(scope.progressId, [
    { cost: caseRow?.cost_start_interview ?? 0, key: startKey(person.person_id) },
    { cost: caseRow?.cost_confront ?? 0, key: payKey },
  ]);

  return withSessionTurn(session.session_id, async () => {
    const ctx = await promptContext(scope, person, session.session_id);

    const matchedFacts = finding.clue_id
      ? ctx.facts.filter(
          (f) => f.disclosure === "on_confront" && knownFact(f) && f.reveal_clue_id === finding.clue_id,
        )
      : [];
    const newlyRevealed = matchedFacts.map((f) => f.knowledge_id).filter((id) => !ctx.revealed.has(id));
    const unlockRules = finding.clue_id
      ? await prisma.unlock_rules.findMany({
          where: {
            case_id: caseId,
            trigger_type: "confront",
            trigger_person_id: person.person_id,
            trigger_clue_id: finding.clue_id,
          },
          select: { rule_id: true, notify_message: true },
        })
      : [];

    const confrontation: PromptConfrontation = {
      evidence_title: evidence.title,
      evidence_description: evidence.description,
      newly_revealed: newlyRevealed,
    };

    const out = await askGemini({
      caseTitle: ctx.caseTitle,
      person: promptPerson(person),
      statements: ctx.statements,
      facts: ctx.facts,
      revealed: new Set([...ctx.revealed, ...newlyRevealed]),
      history: ctx.history,
      question: text,
      confrontation,
    });

    const freeIds = new Set(
      ctx.facts.filter((f) => f.disclosure === "free" && knownFact(f)).map((f) => f.knowledge_id),
    );
    const freeUsed = out.usedKnowledgeIds.filter((id) => freeIds.has(id) && !ctx.revealed.has(id));
    const toReveal = [...new Set([...newlyRevealed, ...freeUsed])];

    const saved = await prisma.$transaction(async (tx) => {
      await lockSessionTurn(tx, session.session_id, session.last_message_at);
      await chargeInterview(tx, scope.progressId, person);
      await spend(
        tx,
        scope.progressId,
        "confront",
        payKey,
        `Confronted ${person.full_name} with ${finding.display_code}`,
      );
      const question = await tx.interview_messages.create({
        data: {
          session_id: session.session_id,
          sender_type: "investigator",
          message_type: "confrontation",
          message_text: text || `Presented ${finding.display_code}: ${evidence.title}`,
          confront_finding_id: finding.evidence_id,
        },
      });
      const reply = await tx.interview_messages.create({
        data: { session_id: session.session_id, sender_type: "person", message_text: out.reply },
      });
      await saveMood(tx, reply.message_id, out.mood);
      if (toReveal.length) {
        await tx.progress_revealed_facts.createMany({
          data: toReveal.map((id) => ({ progress_id: scope.progressId, knowledge_id: id, message_id: reply.message_id })),
          skipDuplicates: true,
        });
      }
      let fired: typeof unlockRules = [];
      if (unlockRules.length) {
        const already = await tx.progress_unlocks.findMany({
          where: { progress_id: scope.progressId, rule_id: { in: unlockRules.map((r) => r.rule_id) } },
          select: { rule_id: true },
        });
        const done = new Set(already.map((a) => a.rule_id));
        fired = unlockRules.filter((r) => !done.has(r.rule_id));
        if (fired.length) {
          await tx.progress_unlocks.createMany({
            data: fired.map((r) => ({ progress_id: scope.progressId, rule_id: r.rule_id })),
            skipDuplicates: true,
          });
        }
      }
      await tx.interview_sessions.update({
        where: { session_id: session.session_id },
        data: { last_message_at: reply.created_at },
      });
      return { question, reply, fired, pointsRemaining: await pointsNow(tx, scope.progressId) };
    });

    const revealedNow = ctx.facts.filter((f) => toReveal.includes(f.knowledge_id));
    // only what the player can see now (Step 3.8 rules); a rule's notify_message of a hidden item waits for /notifications
    const notifications = await messagesForUnlocks(scope, saved.fired.map((r) => r.rule_id));
    return {
      messages: [messageDto(saved.question), messageDto(saved.reply, out.mood)],
      reply: out.reply,
      mood: out.mood,
      revealed: revealedNow.map((f) => ({ knowledge_id: f.knowledge_id.toString(), fact_text: f.fact_text })),
      points_remaining: saved.pointsRemaining,
      notifications,
    };
  });
}

export async function personMessageForVoice(userId: bigint, messageId: bigint) {
  const m = await prisma.interview_messages.findFirst({
    where: {
      message_id: messageId,
      sender_type: "person",
      interview_sessions: { case_progress: { user_id: userId } },
    },
    select: { message_text: true, interview_sessions: { select: { person_id: true } } },
  });
  if (!m) throw new HttpError(404, "Message not found", "MESSAGE_NOT_FOUND");
  const moods = await moodsFor([messageId]);
  return {
    text: m.message_text.slice(0, 600),
    personId: m.interview_sessions.person_id,
    mood: moods.get(messageId.toString()) ?? "calm",
  };
}
