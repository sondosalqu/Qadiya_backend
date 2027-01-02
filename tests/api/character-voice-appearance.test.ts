import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";

/* Migration v4.11 (Mayar's) on the Neon test branch: persons.voice_name, persons.appearance and
   interview_messages.mood. All three are optional; appearance is a JSON object or NULL, mood is one of six
   values or NULL. A published case's characters cannot change (v4.9 frz_content covers the new columns).
   Gemini is a mock. A TEST-VA-… case, removed at the end. */

const ai = vi.hoisted(() => ({ generateJson: vi.fn(), generateSpeech: vi.fn() }));
vi.mock("../../src/services/gemini.service.js", () => ({
  geminiEnabled: () => true,
  generateJson: ai.generateJson,
  generateSpeech: ai.generateSpeech,
}));

const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { Prisma } = await import("../../src/generated/prisma/client.js");
const { signToken } = await import("../../src/utils/jwt.js");
const { env } = await import("../../src/config/env.js");
const { knowledgeVersion, publishFixtures, purgeTestCases } = await import("./fixtures.js");

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = `TEST-VA-case-${RUN}`;
const T = { timeout: 90_000 };
const MOODS = ["calm", "nervous", "angry", "defensive", "sad", "confessing"];
const LOOK = { skin_tone: "#C68642", hair_style: "short", hair_color: "#2B1B0F", facial_hair: "beard", glasses: true };   // Mayar's CharacterAppearance keys
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });

/** the error of a statement, or "allowed" (a refused statement changes nothing) */
async function attempt(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return "allowed"; } catch (e) {
    const err = e as Error & { cause?: unknown };
    return [err.message, JSON.stringify(err.cause ?? null, Object.getOwnPropertyNames(err.cause ?? {}))].join(" | ");
  }
}
const personRow = (k: string) => prisma.persons.findUniqueOrThrow({ where: { person_id: need(k) } });

// a character as the importer and the admin pages wrote them before v4.11: none of the new fields
const OLD_SHAPE = {
  full_name: "Lina Saleem", person_role: "witness", status_label: "Neighbour", relation_to_victim: "Neighbour",
  age: 34, occupation: "Teacher", bio: "Lives next door.", stated_alibi: "At home", photo_url: "/media/va-lina.jpg",
  personality_prompt: "Careful", speaking_style: "Formal", is_interrogable: true, is_hidden_initially: false, display_order: 2, code: "P-02",
};

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"]] as const) {
    const name = `va_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  ids.case = (await prisma.cases.create({
    data: { case_number: NUM, title: "Voice and look", case_type: "theft", created_by: need("u_admin"), initial_points: 100, cost_start_interview: 0 },
    select: { case_id: true },
  })).case_id;
  ids.old = (await prisma.persons.create({ data: { case_id: need("case"), ...OLD_SHAPE }, select: { person_id: true } })).person_id;
  ids.omar = (await prisma.persons.create({
    data: { case_id: need("case"), full_name: "Omar Khatib", person_role: "suspect", code: "P-01", display_order: 1, voice_name: "Kore", appearance: LOOK },
    select: { person_id: true },
  })).person_id;
  ids.fact = (await prisma.character_knowledge.create({
    data: { person_id: need("omar"), fact_text: "I was at the bar until ten", disclosure: "free", is_truthful: true } as never, select: { knowledge_id: true },
  })).knowledge_id;
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [NUM] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `va_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("v4.11 columns (draft case)", () => {
  it("the three columns are optional, with no default, and the two CHECKs are there", T, async () => {
    const cols = await prisma.$queryRaw<{ t: string; c: string; type: string; len: number | null; nullable: string; def: string | null }[]>`
      SELECT table_name AS t, column_name AS c, data_type AS type, character_maximum_length AS len, is_nullable AS nullable, column_default AS def
        FROM information_schema.columns WHERE table_schema = 'public'
         AND ((table_name = 'persons' AND column_name IN ('voice_name', 'appearance')) OR (table_name = 'interview_messages' AND column_name = 'mood'))
       ORDER BY 1, 2`;
    expect(cols).toEqual([
      { t: "interview_messages", c: "mood", type: "character varying", len: 12, nullable: "YES", def: null },
      { t: "persons", c: "appearance", type: "jsonb", len: null, nullable: "YES", def: null },
      { t: "persons", c: "voice_name", type: "character varying", len: 30, nullable: "YES", def: null },
    ]);
    const checks = await prisma.$queryRaw<{ n: string }[]>`
      SELECT conname AS n FROM pg_constraint WHERE contype = 'c' AND conname IN ('chk_persons_appearance_object', 'chk_interview_messages_mood') ORDER BY 1`;
    expect(checks.map((r) => r.n)).toEqual(["chk_interview_messages_mood", "chk_persons_appearance_object"]);
  });

  it("a character written the old way keeps every field, and gets NULL voice and look", T, async () => {
    const p = await personRow("old");
    expect(p).toMatchObject(OLD_SHAPE);
    expect(p.voice_name).toBeNull();
    expect(p.appearance).toBeNull();
  });

  it("the voice and the look accept NULL", T, async () => {
    await prisma.persons.update({ where: { person_id: need("old") }, data: { voice_name: "Leda", appearance: { headwear: "hijab" } } });
    await prisma.persons.update({ where: { person_id: need("old") }, data: { voice_name: null, appearance: Prisma.DbNull } });
    const p = await personRow("old");
    expect(p.voice_name).toBeNull();
    expect(p.appearance).toBeNull();
    expect(p).toMatchObject(OLD_SHAPE);
  });

  it("appearance is a JSON object or nothing: arrays, strings, numbers, booleans and JSON null are refused", T, async () => {
    for (const bad of ["[]", '["hat"]', '"tall"', "1", "true", "null"])
      expect(await attempt(() => prisma.$executeRaw`UPDATE persons SET appearance = ${bad}::jsonb WHERE person_id = ${need("old")}`), bad)
        .toMatch(/chk_persons_appearance_object/);
    expect(await attempt(() => prisma.persons.update({ where: { person_id: need("old") }, data: { appearance: ["hat"] } }))).toMatch(/chk_persons_appearance_object/);
    expect((await personRow("old")).appearance).toBeNull();          // nothing was written
    for (const good of ["{}", JSON.stringify(LOOK)])
      expect(await attempt(() => prisma.$executeRaw`UPDATE persons SET appearance = ${good}::jsonb WHERE person_id = ${need("old")}`), good).toBe("allowed");
    expect((await personRow("old")).appearance).toEqual(LOOK);
    await prisma.persons.update({ where: { person_id: need("old") }, data: { appearance: Prisma.DbNull } });
  });

  it("voice_name holds at most 30 characters", T, async () => {
    expect(await attempt(() => prisma.$executeRaw`UPDATE persons SET voice_name = ${"x".repeat(31)} WHERE person_id = ${need("old")}`)).toMatch(/too long|22001/);
    expect((await personRow("old")).voice_name).toBeNull();
  });

  it("Character Knowledge still saves on a draft, and leaves the voice and the look alone", T, async () => {
    const r = await request(app).put(`/api/admin/persons/${need("omar")}/knowledge`).set(auth("admin"))
      .set("If-Match", await knowledgeVersion(app, tok.admin, need("omar"), "sheet")).send({
      personality_prompt: "Calm, hides his debts", speaking_style: "Short answers",
      facts: [{ knowledge_id: String(need("fact")), fact_text: "I was at the bar until ten", disclosure: "free", is_truthful: true }],
    });
    expect(r.status).toBe(200);
    const p = await personRow("omar");
    expect(p.personality_prompt).toBe("Calm, hides his debts");
    expect(p.voice_name).toBe("Kore");
    expect(p.appearance).toEqual(LOOK);
  });
});

describe("after publishing", () => {
  beforeAll(async () => {
    await publishFixtures(need("case"));
    expect((await request(app).post(`/api/cases/${need("case")}/open`).set(auth("a"))).status).toBe(200);
  }, 60_000);

  it("a published character's voice and look cannot change (Prisma and SQL); nothing changes", T, async () => {
    const before = await personRow("omar");
    expect(await attempt(() => prisma.persons.update({ where: { person_id: need("omar") }, data: { voice_name: "Zephyr" } }))).toMatch(/QD_NOT_A_DRAFT/);
    expect(await attempt(() => prisma.persons.update({ where: { person_id: need("omar") }, data: { appearance: { headwear: "hijab" } } }))).toMatch(/QD_NOT_A_DRAFT/);
    expect(await attempt(() => prisma.persons.update({ where: { person_id: need("omar") }, data: { appearance: Prisma.DbNull } }))).toMatch(/QD_NOT_A_DRAFT/);
    expect(await attempt(() => prisma.$executeRaw`UPDATE persons SET voice_name = NULL WHERE person_id = ${need("old")}`)).toMatch(/QD_NOT_A_DRAFT/);
    expect(await personRow("omar")).toEqual(before);
  });

  it("the interview shows the character's voice and look; a character without them gets the default voice and a character of the library, the same one everywhere", T, async () => {
    const omar = await request(app).get(`/api/cases/${need("case")}/interviews/${need("omar")}`).set(auth("a"));
    expect(omar.status).toBe(200);
    expect(omar.body.person).toMatchObject({ voice_name: "Kore", appearance: LOOK });
    const old = await request(app).get(`/api/cases/${need("case")}/interviews/${need("old")}`).set(auth("a"));
    expect(old.status).toBe(200);
    // nothing is written for a published case: the choice is made when it is read, and it is the same in every scene
    expect((await personRow("old")).appearance).toBeNull();
    const chosen = old.body.person.appearance;
    expect(chosen).toMatchObject({ base_id: expect.any(String), sex: expect.stringMatching(/^(fe)?male$/), hair_style: expect.any(String), facial_hair: expect.any(String), glasses: expect.any(Boolean) });
    const people = await request(app).get(`/api/cases/${need("case")}/people`).set(auth("a"));
    const stage = await request(app).get(`/api/cases/${need("case")}/conclusion/stage`).set(auth("a"));
    const find = (list: any[], id: bigint) => list.find((p) => p.person_id === String(id))?.appearance;
    expect(find(people.body.people, need("old"))).toEqual(chosen);
    expect(find(people.body.people, need("omar"))).toEqual(omar.body.person.appearance);
    if (stage.status === 200) expect(find(stage.body.cast, need("old"))).toEqual(chosen);
    expect(omar.body.person.appearance.base_id).not.toBe(chosen.base_id);
    expect(old.body.person.voice_name).toBe(env.GEMINI_TTS_DEFAULT_VOICE);
  });

  it("a reply's mood is stored; the question's mood stays NULL", T, async () => {
    ai.generateJson.mockResolvedValueOnce({ reply: "At the bar.", mood: "defensive", used_fact_ids: [] });
    const base = `/api/cases/${need("case")}/interviews/${need("omar")}`;
    expect((await request(app).post(`${base}/start`).set(auth("a"))).status).toBe(200);
    const r = await request(app).post(`${base}/messages`).set(auth("a")).send({ text: "Where were you?" });
    expect(r.status).toBe(200);
    expect(r.body.mood).toBe("defensive");
    const rows = await prisma.interview_messages.findMany({
      where: { interview_sessions: { person_id: need("omar"), case_progress: { user_id: need("u_a") } } },
      orderBy: { message_id: "asc" }, select: { message_id: true, sender_type: true, mood: true },
    });
    expect(rows.map((m) => [m.sender_type, m.mood])).toEqual([["investigator", null], ["person", "defensive"]]);
    ids.reply = rows[1].message_id;
  });

  it("mood takes only the six values or NULL", T, async () => {
    for (const mood of MOODS)
      expect(await attempt(() => prisma.$executeRaw`UPDATE interview_messages SET mood = ${mood} WHERE message_id = ${need("reply")}`), mood).toBe("allowed");
    expect(await attempt(() => prisma.$executeRaw`UPDATE interview_messages SET mood = NULL WHERE message_id = ${need("reply")}`)).toBe("allowed");
    for (const bad of ["happy", "Calm", "", "confessing!"])
      expect(await attempt(() => prisma.$executeRaw`UPDATE interview_messages SET mood = ${bad} WHERE message_id = ${need("reply")}`), bad)
        .toMatch(/chk_interview_messages_mood/);
    expect(await attempt(() => prisma.interview_messages.update({ where: { message_id: need("reply") }, data: { mood: "happy" } }))).toMatch(/chk_interview_messages_mood/);
    expect((await prisma.interview_messages.findUniqueOrThrow({ where: { message_id: need("reply") } })).mood).toBeNull();
  });
});
