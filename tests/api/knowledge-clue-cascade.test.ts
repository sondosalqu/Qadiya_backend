import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Migration v4.10.1: character_knowledge.reveal_clue_id → clues is ON DELETE CASCADE (was SET NULL, which the
   on_confront CHECK refused, so a clue or a whole case with an on_confront fact could not be deleted).
   Draft: deleting a clue deletes only the facts tied to it. Published: the clue cannot be deleted at all.
   TEST-KC-… cases on the Neon test branch, removed at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-KC-${k}-${RUN}`;
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
let adminTok = "";
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };

const fact = async (k: string, person: string, disclosure: "free" | "on_confront" | "never", clue?: string) => {
  ids[k] = (await prisma.character_knowledge.create({
    data: { person_id: need(person), fact_text: `${k} ${RUN}`, disclosure, reveal_clue_id: clue ? need(clue) : null },
    select: { knowledge_id: true },
  })).knowledge_id;
};
const exists = async (...keys: string[]) => {
  const rows = await prisma.character_knowledge.findMany({ where: { knowledge_id: { in: keys.map(need) } }, select: { knowledge_id: true } });
  const have = new Set(rows.map((r) => r.knowledge_id));
  return Object.fromEntries(keys.map((k) => [k, have.has(need(k))]));
};
/** A fresh draft case with one person and the given clues. */
const draftCase = async (k: string, clues: string[]) => {
  ids[k] = (await prisma.cases.create({ data: { case_number: NUM(k), title: `Cascade ${k}`, case_type: "theft", created_by: need("u_admin") }, select: { case_id: true } })).case_id;
  ids[`${k}_p`] = (await prisma.persons.create({ data: { case_id: need(k), full_name: `Person ${k}`, person_role: "suspect" }, select: { person_id: true } })).person_id;
  for (const c of clues)
    ids[c] = (await prisma.clues.create({ data: { case_id: need(k), code: c.toUpperCase(), title: c }, select: { clue_id: true } })).clue_id;
};

beforeAll(async () => {
  const name = `kc_${RUN.toLowerCase()}_admin`;
  ids.u_admin = (await prisma.users.create({
    data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  adminTok = signToken({ sub: String(ids.u_admin), role: "admin" });

  // draft A: two clues, a second person, facts of every kind
  await draftCase("a", ["a1", "a2"]);
  ids.a_q = (await prisma.persons.create({ data: { case_id: need("a"), full_name: "Second", person_role: "witness" }, select: { person_id: true } })).person_id;
  await fact("a_free", "a_p", "free");
  await fact("a_never", "a_p", "never");
  await fact("a_conf1", "a_p", "on_confront", "a1");
  await fact("a_conf2", "a_p", "on_confront", "a2");
  await fact("a_q_conf1", "a_q", "on_confront", "a1");
  await fact("a_q_free", "a_q", "free");
  // draft D: deleted whole through the API
  await draftCase("d", ["d1"]);
  await fact("d_conf", "d_p", "on_confront", "d1");
  await fact("d_free", "d_p", "free");
  // published P: its clue cannot be deleted; purged by the test cleanup role at the end of a test
  await draftCase("p", ["p1"]);
  await fact("p_conf", "p_p", "on_confront", "p1");
  await fact("p_free", "p_p", "free");
  await publishFixtures(need("p"));
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-KC-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `kc_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("the foreign key after v4.10.1", () => {
  it("fk_knowledge_clue is ON DELETE CASCADE, same column and target; the CHECK constraints are unchanged", T, async () => {
    const rows = await prisma.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'character_knowledge'::regclass AND contype IN ('f', 'c') ORDER BY conname`;
    expect(Object.fromEntries(rows.map((r) => [r.conname, r.def]))).toEqual({
      character_knowledge_check: "CHECK ((((disclosure)::text <> 'on_confront'::text) OR (reveal_clue_id IS NOT NULL)))",
      character_knowledge_disclosure_check:
        "CHECK (((disclosure)::text = ANY (ARRAY[('free'::character varying)::text, ('on_confront'::character varying)::text, ('never'::character varying)::text])))",
      character_knowledge_person_id_fkey: "FOREIGN KEY (person_id) REFERENCES persons(person_id) ON DELETE CASCADE",
      fk_knowledge_clue: "FOREIGN KEY (reveal_clue_id) REFERENCES clues(clue_id) ON DELETE CASCADE",
    });
  });
});

describe("a draft", () => {
  it("deleting a clue deletes only the on_confront facts tied to it (any person); every other fact stays", T, async () => {
    await prisma.clues.delete({ where: { clue_id: need("a1") } });
    expect(await exists("a_conf1", "a_q_conf1", "a_free", "a_never", "a_conf2", "a_q_free", "d_conf", "p_conf")).toEqual({
      a_conf1: false, a_q_conf1: false,                                  // tied to the deleted clue
      a_free: true, a_never: true, a_conf2: true, a_q_free: true,          // same case, not tied to it
      d_conf: true, p_conf: true,                                          // other cases
    });
    expect((await prisma.character_knowledge.findUniqueOrThrow({ where: { knowledge_id: need("a_conf2") } })).reveal_clue_id).toBe(need("a2"));
    expect(await prisma.persons.count({ where: { person_id: { in: [need("a_p"), need("a_q")] } } })).toBe(2);
  });

  it("the disclosure rules still hold: on_confront without a clue, an unknown disclosure, clearing a clue of an on_confront fact", T, async () => {
    await expect(prisma.character_knowledge.create({ data: { person_id: need("a_p"), fact_text: "x", disclosure: "on_confront" } }))
      .rejects.toThrow(/character_knowledge_check|check constraint/i);
    await expect(prisma.character_knowledge.create({ data: { person_id: need("a_p"), fact_text: "x", disclosure: "sometimes" } }))
      .rejects.toThrow(/disclosure_check|check constraint/i);
    await expect(prisma.character_knowledge.update({ where: { knowledge_id: need("a_conf2") }, data: { reveal_clue_id: null } }))
      .rejects.toThrow(/character_knowledge_check|check constraint/i);
    expect(await exists("a_conf2")).toEqual({ a_conf2: true });
  });

  it("the whole draft is deleted through the API with an on_confront fact in it; nothing of it is left", T, async () => {
    const r = await request(app).delete(`/api/admin/cases/${need("d")}`).set({ Authorization: `Bearer ${adminTok}` });
    expect(r.status, JSON.stringify(r.body)).toBe(204);
    expect(await prisma.cases.count({ where: { case_id: need("d") } })).toBe(0);
    expect(await prisma.clues.count({ where: { case_id: need("d") } })).toBe(0);
    expect(await exists("d_conf", "d_free", "a_free", "a_conf2", "p_conf")).toEqual({
      d_conf: false, d_free: false, a_free: true, a_conf2: true, p_conf: true });
  });
});

describe("a published case", () => {
  it("its clue cannot be deleted (Draft Only), and the fact tied to it stays", T, async () => {
    await expect(prisma.clues.delete({ where: { clue_id: need("p1") } })).rejects.toThrow(/QD_NOT_A_DRAFT/);
    await expect(prisma.$executeRaw`DELETE FROM clues WHERE clue_id = ${need("p1")}`).rejects.toThrow(/QD_NOT_A_DRAFT/);
    expect(await prisma.clues.count({ where: { clue_id: need("p1") } })).toBe(1);
    expect(await exists("p_conf", "p_free")).toEqual({ p_conf: true, p_free: true });
  });

  it("the API refuses to delete it (409), and only the test cleanup role removes it, on_confront fact included", T, async () => {
    const r = await request(app).delete(`/api/admin/cases/${need("p")}`).set({ Authorization: `Bearer ${adminTok}` });
    expect(r.status).toBe(409);
    await expect(prisma.cases.delete({ where: { case_id: need("p") } })).rejects.toThrow();
    expect(await purgeTestCases({ numbers: [NUM("p")] })).toBe(1);
    expect(await prisma.cases.count({ where: { case_id: need("p") } })).toBe(0);
    expect(await exists("p_conf", "p_free", "a_free", "a_conf2")).toEqual({ p_conf: false, p_free: false, a_free: true, a_conf2: true });
  });
});
