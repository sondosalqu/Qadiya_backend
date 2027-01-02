import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { makeCaseReachable, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";
import { signToken } from "../../src/utils/jwt.js";

/* The admin import API, against the real database.
   Everything this file writes (a temporary admin and TEST-IMP-… cases) is deleted at the end.
   It never touches cases that already exist (e.g. QD-001 is already in the shared database). */

const app = createApp();
const FIX = "tests/importer/fixtures";
const QD001 = readFileSync(`${FIX}/QD-001_Police_Case_File.docx`);
const QD002 = readFileSync(`${FIX}/QD-002_The_Olive_Press.docx`);
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-IMP-${RUN}`;
const T = { timeout: 90_000 };

let userId: bigint;
let admin: string;
let player: string;
let original001: any;                      // … and its signed original
let extraction001: any;                    // QD-001 as read by preview, with a test case number

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const preview = (buf: Buffer, name: string, token = admin) =>
  request(app).post("/api/admin/cases/import/preview").set(auth(token)).attach("file", buf, name);
const commit = (extraction: unknown) =>
  commitConfirmed(app, admin, original001, extraction);

beforeAll(async () => {
  const u = await prisma.users.create({
    data: { full_name: "Import Test", username: `imp_test_${RUN.toLowerCase()}`, email: `imp_test_${RUN.toLowerCase()}@test.local`,
            password_hash: "not-a-real-hash", role: "admin" },
    select: { user_id: true },
  });
  userId = u.user_id;
  admin = signToken({ sub: String(userId), role: "admin" });
  player = signToken({ sub: String(userId), role: "investigator" });
}, 60_000);

afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  if (userId) await prisma.users.delete({ where: { user_id: userId } });
}, 60_000);

describe("POST /import/preview", () => {
  it("reads QD-002 and it is ready", T, async () => {
    const r = await preview(QD002, "QD-002.docx");
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(true);
    expect(r.body.extraction.case.case_number).toBe("QD-002");
  });

  it("QD-001 is read, but its number is already in the database", T, async () => {
    const r = await preview(QD001, "QD-001.docx");
    expect(r.status).toBe(200);
    const errors = r.body.problems.filter((p: any) => p.level === "error");
    expect(errors).toEqual([expect.objectContaining({ code: "CASE_NUMBER_EXISTS", path: "case.case_number" })]);
    original001 = r.body.original;
    extraction001 = { ...r.body.extraction, case: { ...r.body.extraction.case, case_number: `${PREFIX}-A` } };
  });

  it("refuses a .txt file", T, async () => {
    const r = await preview(Buffer.from("hello"), "notes.txt");
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("NOT_DOCX");
  });

  it("refuses a broken .docx with the reader's code", T, async () => {
    const r = await preview(Buffer.from("not a zip"), "broken.docx");
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("NOT_A_DOCX");
  });

  it("refuses a file over 15 MB", T, async () => {
    const r = await preview(Buffer.alloc(15 * 1024 * 1024 + 1), "big.docx");
    expect([400, 413]).toContain(r.status);
  });

  it("is for admins only", T, async () => {
    expect((await preview(QD002, "QD-002.docx", player)).status).toBe(403);
    expect((await request(app).post("/api/admin/cases/import/preview").attach("file", QD002, "x.docx")).status).toBe(401);
  });
});

describe("POST /import/validate", () => {
  it("removing a person who has a statement gives an error with its path", T, async () => {
    const x = structuredClone(extraction001);
    const speaker = x.statements[0].person;
    x.persons = x.persons.filter((p: any) => p.key !== speaker);
    const r = await request(app).post("/api/admin/cases/import/validate").set(auth(admin)).send({ original: original001, extraction: x });
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(r.body.problems).toContainEqual(expect.objectContaining({ level: "error", code: "SCHEMA", path: "statements.0.person" }));
  });

  it("the edited QD-001 with a new number is ready", T, async () => {
    const r = await request(app).post("/api/admin/cases/import/validate").set(auth(admin)).send({ original: original001, extraction: extraction001 });
    expect(r.body.ready).toBe(true);
  });
});

describe("POST /import/commit → publish", () => {
  let caseId: string;

  it("saves QD-001 as a draft, with the right count in every table", T, async () => {
    const r = await commit(extraction001);
    expect(r.status).toBe(201);
    caseId = r.body.caseId;
    const x = extraction001;
    const c = r.body.counts;
    expect(c).toMatchObject({
      persons: x.persons.length, person_connections: x.connections.length, evidence_items: x.evidence.length,
      crime_scenes: x.scenes.length, statements: x.statements.length, police_reports: x.reports.length,
      police_observations: x.observations.length, social_posts: x.posts.length,
      social_post_tags: x.posts.reduce((n: number, p: any) => n + new Set(p.tagged).size, 0),
      solution_culprits: x.ground_truth.culprits.length, solution_clues: x.clue_candidates.length,
    });
    expect(c.solution_timeline + r.body.notSaved.filter((n: any) => n.what.startsWith("timeline")).length).toBe(x.ground_truth.timeline.length);

    // what the database really holds
    const id = BigInt(caseId);
    const db = await prisma.cases.findUniqueOrThrow({ where: { case_id: id }, select: { publish_status: true, created_by: true, victim_person_id: true } });
    expect(db.publish_status).toBe("draft");
    expect(db.created_by).toBe(userId);
    expect(db.victim_person_id).not.toBeNull();
    expect(await prisma.persons.count({ where: { case_id: id } })).toBe(c.persons);
    expect(await prisma.evidence_items.count({ where: { case_id: id, origin_type: "police" } })).toBe(c.evidence_items);
    expect(await prisma.statements.count({ where: { case_id: id } })).toBe(c.statements);
    expect(await prisma.clues.count({ where: { case_id: id } })).toBe(c.clues);
    expect(await prisma.solution_timeline.count({ where: { case_id: id } })).toBe(c.solution_timeline);
    expect(await prisma.solution_relationships.count({ where: { case_id: id } })).toBe(c.solution_relationships);
  });

  it("the same case number again → 409", T, async () => {
    expect((await commit(extraction001)).status).toBe(409);
  });

  it("a wrong body → 422 and nothing is written", T, async () => {
    const bad = { ...extraction001, case: { ...extraction001.case, case_number: `${PREFIX}-BAD` }, persons: "nobody" };
    const r = await commit(bad);
    expect(r.status).toBe(422);
    expect(r.body.problems.length).toBeGreaterThan(0);
    expect(await prisma.cases.count({ where: { case_number: `${PREFIX}-BAD` } })).toBe(0);
  });

  it("a draft is never shown to a player", T, async () => {
    const list = await request(app).get("/api/cases").set(auth(player));
    expect(list.body.cases.map((c: any) => String(c.case_id))).not.toContain(caseId);
    expect((await request(app).post(`/api/cases/${caseId}/open`).set(auth(player))).status).toBe(404);
  });

  it("publish is refused while a scene has no image", T, async () => {
    const r = await request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth(admin));
    expect(r.status).toBe(422);
    expect(r.body.problems.some((p: string) => /^scene .+ has no image$/.test(p))).toBe(true);
  });

  it("with images it is published, and players see it — without any solution data", T, async () => {
    await prisma.crime_scenes.updateMany({ where: { case_id: BigInt(caseId) }, data: { image_url: "https://example.test/scene.jpg" } });
    await prisma.evidence_items.updateMany({
      where: { case_id: BigInt(caseId), media_type: { in: ["image", "video"] } }, data: { file_url: "https://example.test/evidence.bin" },
    });
    // 3.5: every Part B item needs a rule the player can reach, every critical clue a region
    const refused = await request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth(admin));
    expect(refused.status).toBe(422);
    expect(refused.body.details.map((d: any) => d.code)).toContain("HIDDEN_WITHOUT_UNLOCK_RULE");
    await makeCaseReachable(BigInt(caseId));
    const r = await request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth(admin));
    expect(r.status, JSON.stringify(r.body).slice(0, 600)).toBe(200);

    const list = await request(app).get("/api/cases").set(auth(player));
    expect(list.body.cases.map((c: any) => String(c.case_id))).toContain(caseId);
    const opened = await request(app).post(`/api/cases/${caseId}/open`).set(auth(player));
    expect(opened.status).toBe(200);

    // S1–S4: nothing from Part C or admin-only fields in any player response
    const sent = JSON.stringify([list.body, opened.body]);
    for (const secret of [extraction001.ground_truth.narrative, "importance", "description_parts", "culprit", "ground_truth", "solution"])
      expect(sent).not.toContain(secret);
  });

  it("a published case cannot be deleted (409); a draft can", T, async () => {
    expect((await request(app).delete(`/api/admin/cases/${caseId}`).set(auth(admin))).status).toBe(409);

    const draft = await commit({ ...extraction001, case: { ...extraction001.case, case_number: `${PREFIX}-B` } });
    expect(draft.status).toBe(201);
    expect((await request(app).delete(`/api/admin/cases/${draft.body.caseId}`).set(auth(admin))).status).toBe(204);
    expect(await prisma.cases.count({ where: { case_id: BigInt(draft.body.caseId) } })).toBe(0);
  });
});
