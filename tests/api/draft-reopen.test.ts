import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { makeCaseReachable, publishFixtures, purgeTestCases } from "./fixtures.js";
import { approveAll, commitConfirmed } from "./import-helpers.js";

/* Phase A: going back to a saved draft. The list, the Case File and the solution read what is in the database and
   write nothing; the same Word file again never quietly becomes a second case. Neon test branch only; its own users
   and TEST-RE-… cases, deleted at the end. */

const app = createApp();
const EXAMPLE = readFileSync("tests/importer/template/QADIYA_Case_Example.docx");
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-RE-${RUN}`;
const T = { timeout: 120_000 };
const ids: bigint[] = [];
let admin = "", second = "", player = "";
let original: any, x0: any, draft = "", published = "";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (path: string, token = admin) => request(app).get(`/api/admin/cases${path}`).set(auth(token));
const send = (what: "validate" | "commit", body: object) => request(app).post(`/api/admin/cases/import/${what}`).set(auth(admin)).send(body);
const edit = (n: string, change: (x: any) => void = () => {}) => {
  const x = structuredClone(x0); x.case.case_number = `${PREFIX}-${n}`; x.case.title = `${PREFIX} ${n}`; change(x); return x;
};
const count = () => prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } });
const codes = (r: any) => r.body.problems.map((p: any) => p.code);
/** everything of the case that these routes or the setup steps could change */
const snapshot = async (id: string) => {
  const where = { case_id: BigInt(id) };
  const all = await Promise.all([
    prisma.cases.findUnique({ where }), prisma.persons.findMany({ where, orderBy: { person_id: "asc" } }), prisma.evidence_items.findMany({ where, orderBy: { evidence_id: "asc" } }),
    prisma.unlock_rules.findMany({ where, orderBy: { rule_id: "asc" } }), prisma.image_regions.findMany({ where, orderBy: { region_id: "asc" } }),
    prisma.character_knowledge.findMany({ where: { persons: where }, orderBy: { knowledge_id: "asc" } }), prisma.solution_clues.findMany({ where, orderBy: { clue_id: "asc" } }),
  ]);
  return JSON.stringify(all, (_k, v) => (typeof v === "bigint" ? String(v) : v));
};

beforeAll(async () => {
  for (const [k, role] of [["a", "admin"], ["b", "admin"], ["p", "investigator"]] as const) {
    const name = `re_${k}_${RUN.toLowerCase()}`;
    const u = await prisma.users.create({ data: { full_name: `Reopen ${k} ${RUN}`, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() }, select: { user_id: true } });
    ids.push(u.user_id);
  }
  [admin, second, player] = ids.map((id, i) => signToken({ sub: String(id), role: i < 2 ? "admin" : "investigator" }));
  const r = await request(app).post("/api/admin/cases/import/preview").set(auth(admin)).attach("file", EXAMPLE, "case.docx");
  original = r.body.original; x0 = r.body.extraction;
  const saved = await commitConfirmed(app, admin, original, edit("A"));
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  draft = saved.body.caseId;
  const other = await commitConfirmed(app, admin, original, edit("PUB"));
  published = other.body.caseId;
  await makeCaseReachable(BigInt(published));
  await publishFixtures(BigInt(published));
}, 180_000);
afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { user_id: { in: ids } } });
}, 60_000);

describe("GET /api/admin/cases (the drafts)", () => {
  it("lists every admin's drafts with who created them; no published case, and nothing of the content", T, async () => {
    const r = await get("?status=draft", second);
    expect(r.status).toBe(200);
    const mine = r.body.cases.filter((c: any) => c.case_number.startsWith(PREFIX));
    expect(mine).toEqual([{ case_id: draft, case_number: `${PREFIX}-A`, title: `${PREFIX} A`, created_by: `Reopen a ${RUN}`, created_at: expect.any(String), updated_at: expect.any(String) }]);
  });

  it("puts the draft that was saved last first", T, async () => {
    const other = (await commitConfirmed(app, admin, original, edit("LAST"))).body.caseId;
    const order = async () => (await get("")).body.cases.map((c: any) => c.case_id).filter((id: string) => id === draft || id === other);
    expect(await order()).toEqual([other, draft]);
    const person = (await get(`/${draft}/knowledge`)).body.persons[0];
    const saved = await request(app).put(`/api/admin/persons/${person.person_id}/knowledge`).set(auth(second)).set("If-Match", person.sheet_version)
      .send({ personality_prompt: person.personality_prompt, speaking_style: person.speaking_style, facts: person.facts.map((f: any) => ({ knowledge_id: f.knowledge_id, fact_text: f.fact_text, disclosure: f.disclosure, is_truthful: f.is_truthful, reveal_clue_id: f.reveal_clue_id ?? f.reveal_clue?.clue_id ?? null })) });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await order()).toEqual([draft, other]);
  });

  it("knows no other status", T, async () => {
    expect((await get("?status=published")).status).toBe(422);
  });
});

describe("the Case File and the solution of a saved case", () => {
  it("the Case File is what was imported, with Part B marked", T, async () => {
    const { status, body: b } = await get(`/${draft}/case-file`, second);
    expect(status).toBe(200);
    const x = edit("A");
    expect(b.case).toMatchObject({ case_id: draft, case_number: x.case.case_number, title: x.case.title, publish_status: "draft", editable: true,
      created_by: `Reopen a ${RUN}`, summary_text: x.summaries.summary_text, short_description: x.summaries.short_description });
    expect(new Date(b.case.incident_at).getTime()).toBe(new Date(x.case.incident_at).getTime());
    expect(b.persons.map((p: any) => [p.code, p.full_name, p.hidden])).toEqual(x.persons.map((p: any) => [p.key, p.name, p.hidden]));
    expect(b.persons.filter((p: any) => p.is_victim).map((p: any) => p.code)).toEqual([x.case.victim]);
    expect(b.evidence.map((e: any) => [e.code, e.title, e.hidden]).sort()).toEqual(x.evidence.map((e: any) => [e.key, e.title, e.hidden]).sort());
    expect(b.statements.map((s: any) => s.statement_text).sort()).toEqual(x.statements.map((s: any) => s.text).sort());
    for (const k of ["connections", "scenes", "reports", "observations", "posts"]) expect(b[k].length, k).toBe(x[k].length);
    expect(b.statements.every((s: any) => s.person)).toBe(true);
  });

  it("Part C is only in the solution: not in the list, not in the Case File", T, async () => {
    const s = await get(`/${draft}/solution`);
    expect(s.status).toBe(200);
    expect(s.body.solution.narrative).toBe(x0.ground_truth.narrative);
    expect(s.body.culprits.map((c: any) => c.name.split(" ")[0])).toEqual(x0.ground_truth.culprits.map((c: any) => c.person));
    expect(s.body.timeline.length).toBeGreaterThan(0);
    expect(s.body.clues.some((c: any) => c.importance === "critical")).toBe(true);

    const open = JSON.stringify((await get(`/${draft}/case-file`)).body) + JSON.stringify((await get("")).body);
    const facts = await prisma.character_knowledge.findMany({ where: { persons: { case_id: BigInt(draft) } }, select: { fact_text: true } });
    const people = await prisma.persons.findMany({ where: { case_id: BigInt(draft), personality_prompt: { not: null } }, select: { personality_prompt: true } });
    expect(facts.length).toBeGreaterThan(0);
    expect(people.length).toBeGreaterThan(0);
    for (const secret of [s.body.solution.narrative, ...facts.map((f) => f.fact_text), ...people.map((p) => p.personality_prompt!)])
      expect(open).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(open).not.toMatch(/"(solution|culprits|clues|importance|personality_prompt|speaking_style)"/);
  });

  it("nothing is kept by the browser, and reading changes nothing", T, async () => {
    const before = await snapshot(draft);
    for (const path of ["", `/${draft}/case-file`, `/${draft}/solution`, `/${draft}/game-rules`, `/${draft}/knowledge`, `/${draft}/publish-check`, `/${draft}/media`]) {
      const r = await get(path);
      expect(r.status, path).toBe(200);
      expect(r.headers["cache-control"], path).toBe("no-store");
    }
    expect(await snapshot(draft)).toBe(before);
  });

  it("a player, a visitor and an unknown case get nothing", T, async () => {
    for (const path of ["", `/${draft}/case-file`, `/${draft}/solution`, `/${published}/case-file`, `/${published}/solution`]) {
      const p = await get(path, player);
      expect([p.status, Object.keys(p.body)], path).toEqual([403, ["error"]]);
      expect((await request(app).get(`/api/admin/cases${path}`)).status, path).toBe(401);
    }
    for (const what of ["case-file", "solution"]) {
      expect((await get(`/999999999999/${what}`)).status).toBe(404);
      expect((await get(`/x/${what}`)).status).toBe(422);
    }
  });
});

describe("a published case", () => {
  it("is read as it is, not editable, and every change is refused without a trace", T, async () => {
    const before = await snapshot(published);
    const file = await get(`/${published}/case-file`);
    expect(file.body.case).toMatchObject({ publish_status: "published", editable: false });
    expect((await get(`/${published}/solution`)).status).toBe(200);
    const rules = (await get(`/${published}/game-rules`)).body;
    expect(rules.case.editable).toBe(false);
    const person = file.body.persons[0].id;
    for (const r of [
      await request(app).put(`/api/admin/cases/${published}/points`).set(auth(admin)).send({ ...rules.points, initial_points: 7 }),
      await request(app).delete(`/api/admin/cases/${published}/unlock-rules/${rules.rules[0].rule_id}`).set(auth(admin)),
      await request(app).put(`/api/admin/persons/${person}/knowledge`).set(auth(admin)).send({ personality_prompt: null, speaking_style: null, facts: [] }),
      await request(app).delete(`/api/admin/cases/${published}/media/cover/${published}`).set(auth(admin)),
      await request(app).post(`/api/admin/cases/${published}/publish`).set(auth(admin)),
    ]) expect([r.status, r.body.error?.code]).toEqual([409, "NOT_A_DRAFT"]);
    expect(await snapshot(published)).toBe(before);
  });
});

describe("the same Word file again", () => {
  it("with the same number: refused, and the answer says which saved draft it is", T, async () => {
    const n = await count();
    const v = await send("validate", { original, extraction: edit("A") });
    const c = await send("commit", { original, extraction: edit("A"), approvals: approveAll(v.body) });
    expect([c.status, c.body.error.code]).toEqual([409, "CASE_NUMBER_EXISTS"]);
    for (const r of [v, c])
      expect(r.body.problems).toContainEqual(expect.objectContaining({ level: "error", code: "CASE_NUMBER_EXISTS",
        existing: { case_id: draft, case_number: `${PREFIX}-A`, title: `${PREFIX} A`, publish_status: "draft" } }));
    expect(await count()).toBe(n);
  });

  it("of a published case: the answer says it is published", T, async () => {
    const v = await send("validate", { original, extraction: edit("PUB") });
    expect(v.body.problems.find((p: any) => p.code === "CASE_NUMBER_EXISTS").existing).toMatchObject({ case_id: published, publish_status: "published" });
  });

  it("two saves at the same moment make one case, and the other is told which", T, async () => {
    const x = edit("RACE");
    const approvals = approveAll((await send("validate", { original, extraction: x })).body);
    const both = await Promise.all([send("commit", { original, extraction: x, approvals }), send("commit", { original, extraction: x, approvals })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const [won, lost] = both[0].status === 201 ? both : [both[1], both[0]];
    expect(lost.body.problems.find((p: any) => p.code === "CASE_NUMBER_EXISTS").existing.case_id).toBe(won.body.caseId);
  });

  it("when the number of the file is taken, another number must be confirmed on its own", T, async () => {
    // the same file, whose own number is saved now
    const file = structuredClone(original.extraction);
    file.case.case_number = `${PREFIX}-A`; file.case.title = `${PREFIX} A`;
    const { signOriginal } = await import("../../src/services/import-original.service.js");
    const signed = signOriginal(file, ids[0]);
    const x = structuredClone(file); x.case.case_number = `${PREFIX}-COPY`;
    const n = await count();
    const v = await send("validate", { original: signed, extraction: x });
    expect(v.body.problems).toContainEqual(expect.objectContaining({ level: "warning", code: "FILE_NUMBER_EXISTS", existing: expect.objectContaining({ case_id: draft }) }));
    const change = v.body.changes.find((c: any) => c.path === "case.case_number");
    expect(change).toMatchObject({ approval: true, before: `${PREFIX}-A`, after: `${PREFIX}-COPY`, reasons: [expect.objectContaining({ code: "FILE_NUMBER_EXISTS" })] });
    const all = approveAll(v.body);
    const refused = await send("commit", { original: signed, extraction: x, approvals: { ...all, items: all.items.filter((i) => i !== change.id) } });
    expect([refused.status, refused.body.error.code]).toEqual([422, "CHANGES_NOT_CONFIRMED"]);
    expect(await count()).toBe(n);
    expect((await send("commit", { original: signed, extraction: x, approvals: all })).status).toBe(201);
  });

  it("another case with the same title is a warning, not an error", T, async () => {
    const v = await send("validate", { original, extraction: edit("OTHER", (x) => { x.case.title = `${PREFIX} pub`.toUpperCase(); }) });
    expect(v.body.problems).toContainEqual(expect.objectContaining({ level: "warning", code: "SAME_TITLE_EXISTS", existing: expect.objectContaining({ case_id: published }) }));
    expect(codes(v)).not.toContain("CASE_NUMBER_EXISTS");
    expect(v.body.ready).toBe(true);
  });
});
