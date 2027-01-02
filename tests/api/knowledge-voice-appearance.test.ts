import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { env } from "../../src/config/env.js";
import { knowledgeVersion, publishFixtures, purgeTestCases } from "./fixtures.js";

/* Character Knowledge admin, v4.11: the interview voice (persons.voice_name) and the 3D look (persons.appearance)
   through GET /api/admin/cases/:caseId/knowledge and PUT /api/admin/persons/:personId/knowledge.
   The voice is one of Mayar's Gemini voices; the look has exactly the keys of her CharacterAppearance.
   A field left out of the PUT stays as it is, so saving the look never touches the facts or the personality.
   Draft Only, admin only. TEST-KV-… cases on the Neon test branch, removed at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-KV-${k}-${RUN}`;
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const get = (k: string, who = "admin") => request(app).get(`/api/admin/cases/${need(k)}/knowledge`).set(auth(who));
/** saves as an admin who opened the page just now, with the version of the part the body is about */
const put = async (person: string, body: unknown, who = "admin") => request(app).put(`/api/admin/persons/${need(person)}/knowledge`).set(auth(who))
  .set("If-Match", await knowledgeVersion(app, tok.admin, need(person), "voice_name" in (body as object) || "appearance" in (body as object) ? "look" : "sheet")).send(body as object);
const SECRET = `SECRET-${RUN}`;
const LOOK = { skin_tone: "#C68642", hair_style: "short", hair_color: "#2B1D14", facial_hair: "beard", headwear: "none", glasses: true, shirt_color: "#2D4A7A" };

/** everything of one character: the personality, the voice, the look and the facts (with their ids) */
async function character(k: string) {
  const p = await prisma.persons.findUniqueOrThrow({
    where: { person_id: need(k) },
    select: {
      full_name: true, personality_prompt: true, speaking_style: true, voice_name: true, appearance: true,
      character_knowledge: { orderBy: { knowledge_id: "asc" }, select: { knowledge_id: true, fact_text: true, disclosure: true, is_truthful: true, reveal_clue_id: true } },
    },
  });
  return p;
}
const personOf = async (c: string, k: string) => (await get(c)).body.persons.find((p: { person_id: string }) => p.person_id === String(need(k)));

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `kv_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  for (const k of ["draft", "pub"])
    ids[k] = (await prisma.cases.create({ data: { case_number: NUM(k), title: `Voice ${k}`, case_type: "theft", created_by: need("u_admin") }, select: { case_id: true } })).case_id;
  const person = async (k: string, c: string, data: object) => {
    ids[k] = (await prisma.persons.create({ data: { case_id: need(c), person_role: "suspect", ...data } as never, select: { person_id: true } })).person_id;
  };
  await person("p", "draft", { full_name: "Omar Khatib", personality_prompt: "Calm, careful", speaking_style: "Short answers" });
  // names that must never decide a voice, a hijab or a beard
  await person("named", "draft", { full_name: "Sheikh Fatima Hijab Beard", person_role: "witness" });
  await person("pp", "pub", { full_name: "Published Person", personality_prompt: `${SECRET} personality`, speaking_style: `${SECRET} style`, voice_name: "Kore", appearance: LOOK });
  ids.k1 = (await prisma.clues.create({ data: { case_id: need("draft"), code: "CL-01", title: "Knife" }, select: { clue_id: true } })).clue_id;
  for (const [k, data] of [
    ["f1", { fact_text: "I was at the bar", disclosure: "free", is_truthful: false }],
    ["f2", { fact_text: "I hid the knife", disclosure: "on_confront", is_truthful: true, reveal_clue_id: need("k1") }],
    ["f3", { fact_text: "I owed him money", disclosure: "never", is_truthful: true }],
  ] as const) ids[k] = (await prisma.character_knowledge.create({ data: { person_id: need("p"), ...data } as never, select: { knowledge_id: true } })).knowledge_id;
  ids.fp = (await prisma.character_knowledge.create({ data: { person_id: need("pp"), fact_text: `${SECRET} fact`, disclosure: "never" }, select: { knowledge_id: true } })).knowledge_id;
  await publishFixtures(need("pub"));
  expect((await request(app).post(`/api/cases/${need("pub")}/open`).set(auth("player"))).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-KV-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `kv_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("read", () => {
  it("every person has voice_name and appearance (null when not set), and the default voice is named", T, async () => {
    const r = await get("draft");
    expect(r.status).toBe(200);
    expect(r.body.default_voice).toBe(env.GEMINI_TTS_DEFAULT_VOICE);
    expect(await personOf("draft", "p")).toMatchObject({ voice_name: null, appearance: null, personality_prompt: "Calm, careful" });
    expect(await personOf("pub", "pp")).toMatchObject({ voice_name: "Kore", appearance: LOOK });
  });

  it("a stored look with keys Character3D does not know shows only the known keys", T, async () => {
    await prisma.$executeRaw`UPDATE persons SET appearance = '{"gender":"male","hair_style":"long","hair_color":"#aa0000"}'::jsonb WHERE person_id = ${need("named")}`;
    expect((await personOf("draft", "named")).appearance).toEqual({ hair_style: "long", hair_color: "#AA0000" });
    await prisma.$executeRaw`UPDATE persons SET appearance = NULL WHERE person_id = ${need("named")}`;
  });
});

describe("write (a draft)", () => {
  it("saves the voice and the look alone; the personality and every fact stay exactly as they were", T, async () => {
    const before = await character("p");
    const r = await put("p", { voice_name: "Charon", appearance: LOOK });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ voice_name: "Charon", appearance: LOOK, personality_prompt: "Calm, careful", speaking_style: "Short answers" });
    expect(r.body.facts.map((f: { knowledge_id: string }) => f.knowledge_id)).toEqual(["f1", "f2", "f3"].map((k) => String(need(k))));
    expect(await character("p")).toEqual({ ...before, voice_name: "Charon", appearance: LOOK });
    expect(await personOf("draft", "p")).toMatchObject({ voice_name: "Charon", appearance: LOOK });
  });

  it("changes them: a new voice, and a new look replaces the old one whole (keys not sent are gone); colours are kept as #RRGGBB", T, async () => {
    const before = await character("p");
    const look = { headwear: "hijab", headwear_color: "#3e5c76", hair_style: "long" };
    const r = await put("p", { voice_name: "Leda", appearance: look });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const now = await character("p");
    expect(now.voice_name).toBe("Leda");
    expect(now.appearance).toEqual({ headwear: "hijab", headwear_color: "#3E5C76", hair_style: "long" });
    expect({ ...now, voice_name: null, appearance: null }).toEqual({ ...before, voice_name: null, appearance: null });
  });

  it("the voice and the look can be removed (null, or {} for the look); the facts stay", T, async () => {
    const before = await character("p");
    expect((await put("p", { voice_name: null })).status).toBe(200);
    expect((await character("p")).voice_name).toBeNull();
    expect((await character("p")).appearance).not.toBeNull();     // only the voice was sent
    expect((await put("p", { appearance: {} })).status).toBe(200);
    expect((await character("p")).appearance).toBeNull();
    await put("p", { appearance: LOOK });
    expect((await put("p", { appearance: null })).status).toBe(200);
    const now = await character("p");
    expect(now).toEqual({ ...before, voice_name: null, appearance: null });
    expect(await personOf("draft", "p")).toMatchObject({ voice_name: null, appearance: null });
  });

  it("a full sheet without voice or look (the current admin page) keeps the voice and the look", T, async () => {
    await put("p", { voice_name: "Puck", appearance: { glasses: true } });
    const r = await put("p", {
      personality_prompt: "Nervous now", speaking_style: "Long answers",
      facts: [{ knowledge_id: String(need("f1")), fact_text: "I was at the bar", disclosure: "free", is_truthful: false }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const now = await character("p");
    expect(now).toMatchObject({ personality_prompt: "Nervous now", speaking_style: "Long answers", voice_name: "Puck", appearance: { glasses: true } });
    expect(now.character_knowledge.map((f) => f.knowledge_id)).toEqual([need("f1")]);   // facts sent = the whole list
  });

  it("wrong values are refused with 422 and change nothing", T, async () => {
    const before = await character("p");
    for (const body of [
      {}, { voice_name: "kore" }, { voice_name: "Alloy" }, { voice_name: "" }, { voice_name: 5 }, { voice_gender: "male" },
      { appearance: [] }, { appearance: "tall" }, { appearance: { gender: "male" } }, { appearance: { skin_tone: "red" } },
      { appearance: { skin_tone: "#FFF" } }, { appearance: { hair_color: "#GGGGGG" } }, { appearance: { shirt_color: "2D4A7A" } },
      { appearance: { hair_style: "curly" } }, { appearance: { facial_hair: "goatee" } }, { appearance: { headwear: "cap" } },
      { appearance: { glasses: "yes" } }, { appearance: { headwear_color: 123 } }, { appearance: { hair_style: null } },
      { voice_name: "Puck", appearance: { hair_style: "curly" } },            // one bad field: nothing of the body is saved
    ]) {
      const r = await put("p", body);
      expect(r.status, JSON.stringify(body)).toBe(422);
    }
    expect(await character("p")).toEqual(before);
  });

  it("nothing is guessed from the name: a person called 'Sheikh Fatima Hijab Beard' gets no voice and no look", T, async () => {
    const r = await put("named", { personality_prompt: "Talkative", speaking_style: null, facts: [] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ voice_name: null, appearance: null });
    expect(await character("named")).toMatchObject({ voice_name: null, appearance: null });
  });
});

describe("a published case", () => {
  it("the voice and the look cannot change through the API: 409 NOT_A_DRAFT, nothing changes", T, async () => {
    const before = await character("pp");
    for (const body of [{ voice_name: "Puck" }, { appearance: { glasses: false } }, { voice_name: null }, { appearance: null }, { appearance: {} }]) {
      const r = await put("pp", body);
      expect(r.status, JSON.stringify(body)).toBe(409);
      expect(r.body.error.code).toBe("NOT_A_DRAFT");
    }
    expect(await character("pp")).toEqual(before);
  });

  it("admin only: a player gets 403 and no token 401, for reading and for saving the voice and the look", T, async () => {
    expect((await get("pub", "player")).status).toBe(403);
    expect((await put("p", { voice_name: "Puck" }, "player")).status).toBe(403);
    expect((await request(app).get(`/api/admin/cases/${need("pub")}/knowledge`)).status).toBe(401);
    expect((await request(app).put(`/api/admin/persons/${need("p")}/knowledge`).send({ voice_name: "Puck" })).status).toBe(401);
  });

  it("no player route shows the personality or the facts; the interview shows only the voice and the look", T, async () => {
    const c = need("pub");
    for (const p of ["file", "people", `people/${need("pp")}`, "interviews", `interviews/${need("pp")}`, "notifications"]) {
      const r = await request(app).get(`/api/cases/${c}/${p}`).set(auth("player"));
      expect(r.status, p).toBe(200);
      expect(JSON.stringify(r.body), p).not.toContain(SECRET);
      expect(JSON.stringify(r.body), p).not.toMatch(/personality_prompt|speaking_style|character_knowledge|fact_text|disclosure|is_truthful/);
    }
    const iv = await request(app).get(`/api/cases/${c}/interviews/${need("pp")}`).set(auth("player"));
    expect(iv.body.person).toMatchObject({ voice_name: "Kore", appearance: LOOK });
  });
});
