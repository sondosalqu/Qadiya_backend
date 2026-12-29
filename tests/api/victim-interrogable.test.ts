import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";

/* The victim cannot be interviewed or confronted by default (persons.is_interrogable = false), unless the
   admin allows it in the review; the victim still shows everywhere else (Case File, connections, Notebook,
   Board). Imports QD-001 into TEST-VI-… cases on the Neon test branch and removes them at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-VI-${k}-${RUN}`;
const T = { timeout: 120_000 };

let admin: string;
let player: string;
const users: bigint[] = [];
let original: any;                                // … signed
let base: any;                                    // QD-001 as read by preview
const caseIds: Record<string, string> = {};
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

const commit = async (k: string, x: any) => {
  const r = await commitConfirmed(app, admin, original, { ...x, case: { ...x.case, case_number: NUM(k) } });
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
  caseIds[k] = String(r.body.caseId);
  return BigInt(r.body.caseId);
};
const interrogable = async (caseId: bigint) => Object.fromEntries((await prisma.persons.findMany({
  where: { case_id: caseId }, select: { code: true, is_interrogable: true },
})).map((p) => [p.code!, p.is_interrogable]));
const validate = (x: any) => request(app).post("/api/admin/cases/import/validate").set(auth(admin)).send({ original, extraction: x });
const victimWarnings = (r: { body: any }) => r.body.problems.filter((p: any) => p.code === "VICTIM_INTERROGABLE");

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `vi_${RUN.toLowerCase()}_${k}`;
    const u = await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    });
    users.push(u.user_id);
    if (k === "admin") admin = signToken({ sub: String(u.user_id), role }); else player = signToken({ sub: String(u.user_id), role });
  }
  const r = await request(app).post("/api/admin/cases/import/preview").set(auth(admin))
    .attach("file", readFileSync("tests/importer/fixtures/QD-001_Police_Case_File.docx"), "QD-001.docx");
  expect(r.status).toBe(200);
  base = r.body.extraction;
  original = r.body.original;
  expect(base.case.victim).toBeTruthy();
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-VI-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { user_id: { in: users } } });
}, 60_000);

describe("the import", () => {
  it("by default the victim is saved as not interrogable, every other person as interrogable; no warning", T, async () => {
    expect(victimWarnings(await validate({ ...base, case: { ...base.case, case_number: NUM("check") } }))).toEqual([]);
    const id = await commit("A", base);
    const saved = await interrogable(id);
    const victim = base.case.victim as string;
    expect(saved[victim]).toBe(false);
    for (const p of base.persons.filter((p: any) => p.key !== victim && p.role !== "victim")) expect(saved[p.key], p.key).toBe(true);
  });

  it("the admin may allow the victim (a living victim): a warning, the case still saves, and it is saved as allowed", T, async () => {
    const x = structuredClone(base);
    const v = x.persons.find((p: any) => p.key === x.case.victim);
    v.interrogable = true;
    const check = await validate({ ...x, case: { ...x.case, case_number: NUM("check") } });
    expect(check.body.ready).toBe(true);
    expect(victimWarnings(check)).toEqual([expect.objectContaining({ level: "warning", path: `persons.${x.persons.indexOf(v)}.interrogable` })]);
    const id = await commit("B", x);
    expect((await interrogable(id))[x.case.victim]).toBe(true);
  });

  it("changing the victim moves the default; the admin's own choices on other people stay", T, async () => {
    const x = structuredClone(base);
    const old = x.case.victim as string;
    const [next, other] = x.persons.filter((p: any) => p.key !== old && p.role !== "victim");
    x.persons.find((p: any) => p.key === old).role = "witness";       // the admin says the first one is not the victim after all
    x.case.victim = next.key;                                          // … and picks another person
    other.interrogable = false;                                        // and keeps one person out on purpose
    const saved = await interrogable(await commit("C", x));
    expect(saved[next.key]).toBe(false);                               // the new victim: default off
    expect(saved[old]).toBe(true);                                     // no longer the victim: default on
    expect(saved[other.key]).toBe(false);                              // the admin's choice is kept
  });

  it("an older request without the field gets the safe default (the victim is not interrogable)", T, async () => {
    const x = structuredClone(base);
    for (const p of x.persons) delete p.interrogable;
    const saved = await interrogable(await commit("D", x));
    expect(saved[x.case.victim]).toBe(false);
    expect(Object.values(saved).filter((v) => v).length).toBe(x.persons.filter((p: any) => p.key !== x.case.victim && p.role !== "victim").length);
  });
});

describe("Game Rules and the player", () => {
  it("a confront rule never takes the victim; a suspect still can be confronted", T, async () => {
    const id = caseIds.A;
    const g = await request(app).get(`/api/admin/cases/${id}/game-rules`).set(auth(admin));
    expect(g.status).toBe(200);
    const victim = g.body.options.persons.find((p: any) => p.code === base.case.victim);
    expect(victim).toMatchObject({ interrogable: false });
    const suspect = g.body.options.persons.find((p: any) => p.interrogable && !p.hidden);
    expect(suspect).toBeTruthy();
    const clue = g.body.options.clues[0];
    const target = g.body.options.targets.find((t: any) => !(t.kind === "person" && (t.id === victim.person_id || t.id === suspect.person_id)));
    expect(clue && target).toBeTruthy();
    const rule = (person: string) => request(app).post(`/api/admin/cases/${id}/unlock-rules`).set(auth(admin))
      .send({ trigger_type: "confront", trigger_clue_id: clue.clue_id, trigger_person_id: person, target: { kind: target.kind, id: target.id } });
    const no = await rule(victim.person_id);
    expect(no.status).toBe(422);
    expect(no.body.error.code).toBe("PERSON_NOT_INTERROGABLE");
    expect((await rule(suspect.person_id)).status).toBe(201);
  });

  it("the player sees the victim in the Case File, people, connections, Notebook and Board, marked not interrogable", T, async () => {
    const id = BigInt(caseIds.A);
    await prisma.unlock_rules.deleteMany({ where: { case_id: id } });        // (the rule above; still a draft here)
    await publishFixtures(id);
    const cases = `/api/cases/${id}`;
    expect((await request(app).post(`${cases}/open`).set(auth(player))).status).toBe(200);
    const victimRow = await prisma.persons.findFirstOrThrow({ where: { case_id: id, code: base.case.victim }, select: { person_id: true, is_hidden_initially: true } });
    expect(victimRow.is_hidden_initially).toBe(false);
    const vid = String(victimRow.person_id);

    const people = await request(app).get(`${cases}/people`).set(auth(player));
    expect(people.status).toBe(200);
    expect(people.body.people.find((p: any) => p.person_id === vid)).toMatchObject({ is_interrogable: false });
    const others = people.body.people.filter((p: any) => p.person_id !== vid && p.role !== "victim");
    expect(others.length).toBeGreaterThan(0);
    for (const p of others) expect(p.is_interrogable, p.full_name).toBe(true);

    expect((await request(app).get(`${cases}/file`).set(auth(player))).body.case.victim_person_id).toBe(vid);
    const profile = await request(app).get(`${cases}/people/${vid}`).set(auth(player));
    expect(profile.status).toBe(200);
    expect(profile.body.person).toMatchObject({ person_id: vid, is_interrogable: false });

    const note = await request(app).post(`${cases}/notes`).set(auth(player)).send({ category: "observation", title: "The victim", attachments: [{ kind: "person", ref_id: vid }] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const node = await request(app).post(`${cases}/board/nodes`).set(auth(player)).send({ kind: "person", ref_id: vid });
    expect(node.status, JSON.stringify(node.body)).toBe(201);
  });
});
