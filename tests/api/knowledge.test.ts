import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { knowledgeVersion, publishFixtures, purgeTestCases } from "./fixtures.js";

/* Character Knowledge (admin): GET /api/admin/cases/:caseId/knowledge and PUT /api/admin/persons/:personId/knowledge.
   Owner checks on every knowledge_id and reveal clue, the free / on_confront / never rules, Draft Only, admin only,
   and no secret of a character in any player route. TEST-KN-… cases on the Neon test branch, removed at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-KN-${k}-${RUN}`;
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const get = (k: string, who = "admin") => request(app).get(`/api/admin/cases/${need(k)}/knowledge`).set(auth(who));
/** saves as an admin who opened the page just now (character-version.test.ts covers the conflicts) */
const put = async (person: string, body: object, who = "admin", version?: string) => request(app).put(`/api/admin/persons/${need(person)}/knowledge`).set(auth(who))
  .set("If-Match", version ?? await knowledgeVersion(app, tok.admin, need(person), "sheet")).send(body);
const factsOf = (person: string) => prisma.character_knowledge.findMany({ where: { person_id: need(person) }, orderBy: { knowledge_id: "asc" },
  select: { knowledge_id: true, fact_text: true, disclosure: true, is_truthful: true, reveal_clue_id: true } });
const SECRET = `SECRET-${RUN}`;

const sheet = (facts: object[], extra: object = {}) => ({ personality_prompt: "Calm, careful", speaking_style: "Short answers", facts, ...extra });

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `kn_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  for (const k of ["draft", "other", "pub"])
    ids[k] = (await prisma.cases.create({ data: { case_number: NUM(k), title: `Knowledge ${k}`, case_type: "theft", created_by: need("u_admin") }, select: { case_id: true } })).case_id;
  const person = async (k: string, c: string, name: string, extra: object = {}) => {
    ids[k] = (await prisma.persons.create({ data: { case_id: need(c), full_name: name, person_role: "suspect", ...extra }, select: { person_id: true } })).person_id;
  };
  await person("p", "draft", "Omar Khatib");
  await person("v", "draft", "Saeed Qadri", { person_role: "victim", is_interrogable: false });
  await person("po", "other", "Other Person");
  await person("pp", "pub", "Published Person", { personality_prompt: `${SECRET} personality`, speaking_style: `${SECRET} style` });
  await prisma.cases.update({ where: { case_id: need("draft") }, data: { victim_person_id: need("v") } });
  const scene = (await prisma.crime_scenes.create({ data: { case_id: need("draft"), title: "Hall", image_url: "/media/kn.jpg" }, select: { scene_id: true } })).scene_id;
  ids.k1 = (await prisma.clues.create({ data: { case_id: need("draft"), code: "CL-01", title: "Knife" }, select: { clue_id: true } })).clue_id;
  ids.k2 = (await prisma.clues.create({ data: { case_id: need("draft"), code: "CL-02", title: "Letter" }, select: { clue_id: true } })).clue_id;
  await prisma.image_regions.create({ data: { case_id: need("draft"), scene_id: scene, region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: need("k1") } });
  ids.ko = (await prisma.clues.create({ data: { case_id: need("other"), code: "CL-01", title: "Other" }, select: { clue_id: true } })).clue_id;
  ids.fo = (await prisma.character_knowledge.create({ data: { person_id: need("po"), fact_text: "Other's fact", disclosure: "free" }, select: { knowledge_id: true } })).knowledge_id;
  ids.fp = (await prisma.character_knowledge.create({ data: { person_id: need("pp"), fact_text: `${SECRET} fact`, disclosure: "never" }, select: { knowledge_id: true } })).knowledge_id;
  await publishFixtures(need("pub"));
  expect((await request(app).post(`/api/cases/${need("pub")}/open`).set(auth("player"))).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-KN-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `kn_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("read", () => {
  it("every person with their flags and facts; the clues, and which of them a finding can be made with", T, async () => {
    const r = await get("draft");
    expect(r.status).toBe(200);
    expect(r.body.case).toMatchObject({ editable: true, publish_status: "draft" });
    expect(r.body.persons.find((p: any) => p.person_id === String(need("v")))).toMatchObject({ is_victim: true, interrogable: false, facts: [] });
    expect(r.body.persons.find((p: any) => p.person_id === String(need("p")))).toMatchObject({ is_victim: false, interrogable: true });
    expect(r.body.clues).toEqual([
      { clue_id: String(need("k1")), code: "CL-01", title: "Knife", findable: true },
      { clue_id: String(need("k2")), code: "CL-02", title: "Letter", findable: false },
    ]);
  });

  it("admin only: a player 403, no token 401, a missing case 404", T, async () => {
    expect((await get("draft", "player")).status).toBe(403);
    expect((await put("p", sheet([]), "player")).status).toBe(403);
    expect((await request(app).get(`/api/admin/cases/${need("draft")}/knowledge`)).status).toBe(401);
    expect((await request(app).put(`/api/admin/persons/${need("p")}/knowledge`).send(sheet([]))).status).toBe(401);
    expect((await request(app).get(`/api/admin/cases/999999999999/knowledge`).set(auth("admin"))).status).toBe(404);
    expect((await request(app).put(`/api/admin/persons/999999999999/knowledge`).set(auth("admin")).send(sheet([]))).status).toBe(404);
  });
});

describe("write (a draft)", () => {
  it("adds facts of every kind with the personality; the interview code reads them as saved", T, async () => {
    const r = await put("p", sheet([
      { fact_text: "I was at home", disclosure: "free", is_truthful: false },
      { fact_text: "I hid the knife", disclosure: "on_confront", is_truthful: true, reveal_clue_id: String(need("k1")) },
      { fact_text: "I hated him", disclosure: "never", is_truthful: true },
    ]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.warnings).toEqual([]);
    expect(r.body.facts.map((f: any) => [f.disclosure, f.is_truthful, f.reveal_clue?.code ?? null])).toEqual([
      ["free", false, null], ["on_confront", true, "CL-01"], ["never", true, null]]);
    // what Mayar's interrogation.service reads (persons + character_knowledge columns), unchanged contract
    const p = await prisma.persons.findUniqueOrThrow({ where: { person_id: need("p") }, select: { personality_prompt: true, speaking_style: true } });
    expect(p).toEqual({ personality_prompt: "Calm, careful", speaking_style: "Short answers" });
    expect((await factsOf("p")).map((f) => [f.fact_text, f.disclosure, f.is_truthful, f.reveal_clue_id])).toEqual([
      ["I was at home", "free", false, null], ["I hid the knife", "on_confront", true, need("k1")], ["I hated him", "never", true, null]]);
  });

  it("edits one fact, deletes the one not sent, adds a new one; kept facts keep their id", T, async () => {
    const [a, b] = await factsOf("p");
    const r = await put("p", sheet([
      { knowledge_id: String(a.knowledge_id), fact_text: "I was at home, alone", disclosure: "free", is_truthful: false },
      { knowledge_id: String(b.knowledge_id), fact_text: "I hid the knife", disclosure: "on_confront", is_truthful: true, reveal_clue_id: String(need("k2")) },
      { fact_text: "I owe him money", disclosure: "free", is_truthful: true },
    ], { speaking_style: null }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const now = await factsOf("p");
    expect(now.map((f) => f.fact_text)).toEqual(["I was at home, alone", "I hid the knife", "I owe him money"]);
    expect(now[0].knowledge_id).toBe(a.knowledge_id);
    expect(now[1]).toMatchObject({ knowledge_id: b.knowledge_id, reveal_clue_id: need("k2") });
    expect((await prisma.persons.findUniqueOrThrow({ where: { person_id: need("p") } })).speaking_style).toBeNull();
  });

  it("a knowledge_id of another person, the same id twice, a clue of another case: refused, nothing changes", T, async () => {
    const before = await factsOf("p");
    const [a] = before;
    const no = async (body: object, code: string) => {
      const r = await put("p", body);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.code).toBe(code);
    };
    await no(sheet([{ knowledge_id: String(need("fo")), fact_text: "x", disclosure: "free", is_truthful: true }]), "KNOWLEDGE_NOT_OF_PERSON");
    await no(sheet([{ knowledge_id: String(need("fp")), fact_text: "x", disclosure: "free", is_truthful: true }]), "KNOWLEDGE_NOT_OF_PERSON");
    await no(sheet([{ knowledge_id: String(a.knowledge_id), fact_text: "x", disclosure: "free", is_truthful: true },
                    { knowledge_id: String(a.knowledge_id), fact_text: "y", disclosure: "free", is_truthful: true }]), "FACT_TWICE");
    await no(sheet([{ fact_text: "x", disclosure: "on_confront", is_truthful: true, reveal_clue_id: String(need("ko")) }]), "CLUE_NOT_IN_CASE");
    expect(await factsOf("p")).toEqual(before);
    expect((await prisma.character_knowledge.findUniqueOrThrow({ where: { knowledge_id: need("fo") } })).fact_text).toBe("Other's fact");
  });

  it("the rules of a fact: on_confront needs its clue, free / never have none; the body is checked", T, async () => {
    const fact = (o: object) => sheet([{ fact_text: "x", disclosure: "free", is_truthful: true, ...o }]);
    for (const body of [
      fact({ disclosure: "on_confront" }), fact({ reveal_clue_id: String(need("k1")) }), fact({ disclosure: "never", reveal_clue_id: String(need("k1")) }),
      fact({ disclosure: "sometimes" }), fact({ fact_text: "   " }), fact({ is_truthful: "yes" }), fact({ person_id: "1" }),
      sheet([{ fact_text: "x", disclosure: "free" }]), { ...sheet([]), case_id: "1" }, { facts: "none" },
      sheet(Array.from({ length: 51 }, () => ({ fact_text: "x", disclosure: "free", is_truthful: true }))),
    ]) expect((await put("p", body)).status, JSON.stringify(body).slice(0, 120)).toBe(422);
  });

  it("facts for someone who cannot be interviewed (the victim) are saved, with a warning", T, async () => {
    const r = await put("v", sheet([{ fact_text: "He had enemies", disclosure: "free", is_truthful: true }]));
    expect(r.status).toBe(200);
    expect(r.body.warnings).toEqual([expect.objectContaining({ code: "KNOWLEDGE_ON_NON_INTERROGABLE" })]);
    expect((await get("draft")).body.persons.find((p: any) => p.person_id === String(need("v"))).warnings).toHaveLength(1);
  });

  it("two saves of the same person at the same moment: one is saved, the other is refused, never a mix", T, async () => {
    const one = sheet([{ fact_text: "Version one", disclosure: "free", is_truthful: true }]);
    const two = sheet([{ fact_text: "Version two A", disclosure: "free", is_truthful: true }, { fact_text: "Version two B", disclosure: "never", is_truthful: true }]);
    const v = await knowledgeVersion(app, tok.admin, need("p"), "sheet");
    const rs = await Promise.all([put("p", one, "admin", v), put("p", two, "admin", v)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const texts = (await factsOf("p")).map((f) => f.fact_text);
    expect([["Version one"], ["Version two A", "Version two B"]]).toContainEqual(texts);
  });
});

describe("a published case", () => {
  it("is read only: GET says so, PUT is 409 and changes nothing", T, async () => {
    expect((await get("pub")).body.case.editable).toBe(false);
    const r = await put("pp", sheet([{ fact_text: "changed", disclosure: "free", is_truthful: true }]));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("NOT_A_DRAFT");
    expect((await factsOf("pp")).map((f) => f.fact_text)).toEqual([`${SECRET} fact`]);
  });

  it("no player route shows a character's personality, style or facts", T, async () => {
    const c = need("pub");
    for (const p of ["file", "people", `people/${need("pp")}`, "statements", "social", "evidence", "notes", "timeline", "board", "points", "notifications"]) {
      const r = await request(app).get(`/api/cases/${c}/${p}`).set(auth("player"));
      expect(r.status, p).toBe(200);
      expect(JSON.stringify(r.body), p).not.toContain(SECRET);
      expect(JSON.stringify(r.body), p).not.toMatch(/personality_prompt|speaking_style|character_knowledge|fact_text|disclosure/);
    }
  });
});
