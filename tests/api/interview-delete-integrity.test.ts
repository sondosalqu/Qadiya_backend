import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Migration v4.10.2 on the Neon test branch: the interview record of a player (sessions, messages,
   revealed facts, findings used in confrontations) is kept, and still goes with its case or player.
     progress_revealed_facts.message_id, interview_messages.confront_finding_id and findings.src_message_id
     are ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED: checked at COMMIT, after every cascade.
   A published TEST-DI-… case, three players (a, b, c), removed by the test itself at the end.
   A refused delete fails at COMMIT, so its whole transaction is undone: each one checks that nothing is lost. */

const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = `TEST-DI-case-${RUN}`;
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const one = async (q: Promise<{ id: bigint }[]>) => (await q)[0].id;

/** everything of one player that the interview touches; equal before and after a refused delete */
async function record(who: string) {
  const p = need(`prog_${who}`);
  const [progress] = await prisma.$queryRaw<{ points: number }[]>`SELECT points_remaining AS points FROM case_progress WHERE progress_id = ${p}`;
  return {
    points: progress?.points ?? null,
    ledger: await prisma.progress_activity.count({ where: { progress_id: p } }),
    sessions: await prisma.interview_sessions.count({ where: { progress_id: p } }),
    messages: (await prisma.$queryRaw<{ id: bigint; type: string; finding: bigint | null }[]>`
      SELECT m.message_id AS id, m.message_type AS type, m.confront_finding_id AS finding FROM interview_messages m
        JOIN interview_sessions s USING (session_id) WHERE s.progress_id = ${p} ORDER BY m.message_id`).map((m) => `${m.id}:${m.type}:${m.finding}`),
    facts: (await prisma.progress_revealed_facts.findMany({ where: { progress_id: p }, orderBy: { knowledge_id: "asc" } }))
      .map((f) => `${f.knowledge_id}:${f.message_id}`),
    findings: (await prisma.findings.findMany({ where: { progress_id: p }, orderBy: { evidence_id: "asc" } }))
      .map((f) => `${f.evidence_id}:${f.src_message_id}`),
    evidence: await prisma.evidence_items.count({ where: { progress_id: p } }),
  };
}

/** the error of a statement, or "allowed"; a refused statement changes nothing (its implicit transaction fails) */
async function attempt(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return "allowed"; } catch (e) {
    // an error at COMMIT keeps its details (the constraint) in meta / cause, not in the message
    const err = e as Error & { meta?: unknown; cause?: unknown };
    return [err.message, JSON.stringify(err.meta ?? null), JSON.stringify(err.cause ?? null, Object.getOwnPropertyNames(err.cause ?? {}))].join(" | ");
  }
}

/** a player with an interview: a question, the answer that revealed a fact, and a confrontation with his finding */
async function player(who: string, withSourcedFinding: boolean) {
  const name = `di_${RUN.toLowerCase()}_${who}`;
  ids[`u_${who}`] = (await prisma.users.create({
    data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "investigator", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  const c = need("case");
  const p = ids[`prog_${who}`] = await one(prisma.$queryRaw`
    INSERT INTO case_progress (case_id, user_id, points_remaining, status, started_at)
    VALUES (${c}, ${need(`u_${who}`)}, 100, 'in_progress', now()) RETURNING progress_id AS id`);
  await prisma.progress_activity.create({ data: { progress_id: p, action_type: "start_interview", points_delta: -5, points_after: 95, description: "start" } });
  const finding = async (k: string, code: string, src: bigint | null) => {
    ids[k] = await one(prisma.$queryRaw`
      INSERT INTO evidence_items (case_id, origin_type, media_type, title, progress_id)
      VALUES (${c}, 'investigator', 'image', ${`${who} ${code}`}, ${p}) RETURNING evidence_id AS id`);
    await prisma.$executeRaw`INSERT INTO findings (evidence_id, progress_id, display_code, created_via, src_message_id)
      VALUES (${need(k)}, ${p}, ${code}, ${src ? "interrogation" : "manual"}, ${src})`;
  };
  await finding(`find_${who}`, "F-001", null);
  const s = ids[`sess_${who}`] = await one(prisma.$queryRaw`
    INSERT INTO interview_sessions (progress_id, person_id) VALUES (${p}, ${need("s")}) RETURNING session_id AS id`);
  const msg = async (k: string, sender: string, text: string, confront: bigint | null = null) => {
    ids[k] = await one(prisma.$queryRaw`
      INSERT INTO interview_messages (session_id, sender_type, message_type, message_text, confront_finding_id)
      VALUES (${s}, ${sender}, ${confront ? "confrontation" : "normal"}, ${text}, ${confront}) RETURNING message_id AS id`);
  };
  await msg(`q_${who}`, "investigator", "Where were you?");
  await msg(`ans_${who}`, "person", "At the bar until ten.");
  await msg(`conf_${who}`, "investigator", "Explain this.", need(`find_${who}`));
  await prisma.progress_revealed_facts.create({ data: { progress_id: p, knowledge_id: need("fact"), message_id: need(`ans_${who}`) } });
  if (withSourcedFinding) await finding(`src_${who}`, "F-002", need(`ans_${who}`));   // a finding made from the answer
}

beforeAll(async () => {
  // v4.10.2 must be on the test branch, or these tests would say nothing
  const fks = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_constraint
     WHERE conname IN ('progress_revealed_facts_message_id_fkey', 'fk_msg_confront_finding', 'findings_src_message_id_fkey')
       AND contype = 'f' AND confdeltype = 'a' AND condeferrable AND condeferred`;
  if (fks[0].n !== 3) throw new Error("migration v4.10.2 is not applied on the test branch");

  const admin = `di_${RUN.toLowerCase()}_admin`;
  ids.u_admin = (await prisma.users.create({
    data: { full_name: admin, username: admin, email: `${admin}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  ids.case = (await prisma.cases.create({
    data: { case_number: NUM, title: "Delete integrity", case_type: "theft", created_by: need("u_admin"), initial_points: 100 },
    select: { case_id: true },
  })).case_id;
  ids.s = (await prisma.persons.create({ data: { case_id: need("case"), full_name: "Omar Khatib", person_role: "suspect" }, select: { person_id: true } })).person_id;
  ids.fact = (await prisma.character_knowledge.create({
    data: { person_id: need("s"), fact_text: "I was at the bar until ten", disclosure: "free", is_truthful: true } as never, select: { knowledge_id: true },
  })).knowledge_id;
  await publishFixtures(need("case"));
  await player("a", true);
  await player("b", true);
  await player("c", false);
}, 180_000);

afterAll(async () => {
  // normally the last test has removed the case already; this only runs if it failed
  await purgeTestCases({ numbers: [NUM] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `di_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("a single part of the interview record cannot be deleted", () => {
  it("deleting player A's progress on its own is refused (v4.8)", T, async () => {
    const before = await record("a");
    expect(await attempt(() => prisma.$executeRaw`DELETE FROM case_progress WHERE progress_id = ${need("prog_a")}`)).toMatch(/cannot be deleted on its own/);
    expect(await record("a")).toEqual(before);
  });

  it("deleting a message that a revealed fact points to is refused; the fact keeps its message", T, async () => {
    const before = await record("a");
    expect(before.facts).toEqual([`${need("fact")}:${need("ans_a")}`]);
    expect(await attempt(() => prisma.interview_messages.delete({ where: { message_id: need("ans_a") } })))
      .toMatch(/progress_revealed_facts_message_id_fkey|findings_src_message_id_fkey/);
    expect(await record("a")).toEqual(before);
  });

  it("deleting a finding used in a confrontation is refused (the finding row and its evidence item)", T, async () => {
    const before = await record("a");
    expect(await attempt(() => prisma.$executeRaw`DELETE FROM findings WHERE evidence_id = ${need("find_a")}`)).toMatch(/fk_msg_confront_finding/);
    expect(await attempt(() => prisma.evidence_items.delete({ where: { evidence_id: need("find_a") } }))).toMatch(/fk_msg_confront_finding/);
    expect(await record("a")).toEqual(before);
    expect(before.messages).toContain(`${need("conf_a")}:confrontation:${need("find_a")}`);
  });

  it("deleting an interview session is refused; its messages and facts stay", T, async () => {
    const before = await record("a");
    expect(await attempt(() => prisma.interview_sessions.delete({ where: { session_id: need("sess_a") } })))
      .toMatch(/progress_revealed_facts_message_id_fkey|fk_msg_confront_finding|findings_src_message_id_fkey/);
    expect(await record("a")).toEqual(before);
  });

  it("a finding made from a message protects it too: deleting the fact first does not help, and the fact comes back", T, async () => {
    const before = await record("a");
    expect(await attempt(() => prisma.$transaction(async (tx) => {
      await tx.progress_revealed_facts.delete({ where: { progress_id_knowledge_id: { progress_id: need("prog_a"), knowledge_id: need("fact") } } });
      await tx.interview_messages.delete({ where: { message_id: need("ans_a") } });
    }))).toMatch(/findings_src_message_id_fkey/);
    expect(await record("a")).toEqual(before);                     // the whole transaction was undone
  });

  it("deleting the fact, then its message, in one transaction is allowed (a deliberate delete)", T, async () => {
    const before = await record("c");
    await prisma.$transaction(async (tx) => {
      await tx.progress_revealed_facts.delete({ where: { progress_id_knowledge_id: { progress_id: need("prog_c"), knowledge_id: need("fact") } } });
      await tx.interview_messages.delete({ where: { message_id: need("ans_c") } });
    });
    const after = await record("c");
    expect(after.facts).toEqual([]);
    expect(after.messages).toEqual(before.messages.filter((m) => !m.startsWith(`${need("ans_c")}:`)));
    expect(after.findings).toEqual(before.findings);              // nothing else of player C went with them
    expect(after.points).toBe(before.points);
    expect(after.ledger).toBe(before.ledger);
  });
});

describe("what must still delete", () => {
  it("deleting player A's account removes A's whole record and leaves B untouched", T, async () => {
    const b = await record("b");
    const c = await record("c");
    await prisma.users.delete({ where: { user_id: need("u_a") } });
    const a = await record("a");
    expect(a).toEqual({ points: null, ledger: 0, sessions: 0, messages: [], facts: [], findings: [], evidence: 0 });
    expect(await prisma.interview_messages.count({ where: { message_id: { in: ["q_a", "ans_a", "conf_a"].map(need) } } })).toBe(0);
    expect(await record("b")).toEqual(b);
    expect(await record("c")).toEqual(c);
    expect(b.facts).toEqual([`${need("fact")}:${need("ans_b")}`]);
    expect(await prisma.cases.count({ where: { case_id: need("case") } })).toBe(1);
  });

  it("the app's role cannot delete the published case; nothing of the players is lost", T, async () => {
    const b = await record("b");
    expect(await attempt(() => prisma.cases.delete({ where: { case_id: need("case") } }))).toMatch(/QD_NOT_A_DRAFT/);
    expect(await record("b")).toEqual(b);
  });

  it("the published TEST case is deleted by the authorised path, with every interview record of it", T, async () => {
    const sessions = [need("sess_b"), need("sess_c")];
    expect(await purgeTestCases({ numbers: [NUM] })).toBe(1);
    for (const who of ["b", "c"])
      expect(await record(who)).toEqual({ points: null, ledger: 0, sessions: 0, messages: [], facts: [], findings: [], evidence: 0 });
    expect(await prisma.interview_messages.count({ where: { session_id: { in: sessions } } })).toBe(0);
    expect(await prisma.cases.count({ where: { case_number: NUM } })).toBe(0);
    // the players' accounts are not part of the case: they stay until the cleanup below
    expect(await prisma.users.count({ where: { user_id: { in: [need("u_b"), need("u_c")] } } })).toBe(2);
  });
});
