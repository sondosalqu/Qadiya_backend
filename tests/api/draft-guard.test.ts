import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import request from "supertest";
import sharp from "sharp";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { storage, uploadDir } from "../../src/services/storage.service.js";
import { withDraftCase } from "../../src/services/draft-guard.service.js";
import { createFinding } from "../../src/services/finding.service.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Step 3.3 — Draft Only. A published case (its content and the rules of its game) never changes:
   the API refuses it (assertDraftCase under the case lock) and so does the database (v4.9),
   also for a write that does not go through the API, and also when a write and a publish
   happen at the same moment. Runs on the Neon test branch; every destructive SQL attempt is
   rolled back; the cases are removed with the test cleanup role at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 120_000 };
const NUM = (k: string) => `TEST-DG-${k}-${RUN}`;

type Ids = Record<string, bigint>;
const cases: Ids = {};
const users: Ids = {};
const tok: Record<string, string> = {};
const content: Record<string, Ids> = {};
const need = (o: Ids, k: string) => {
  const v = o[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);
  return v;
};
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
let jpeg: Buffer;

/** runs the statements in one transaction that is always rolled back; "allowed" or the first error */
async function tryInRollback(...sql: string[]): Promise<string> {
  let result = "allowed";
  try {
    await prisma.$transaction(async (tx) => {
      try {
        for (const s of sql) await tx.$executeRawUnsafe(s);
      } catch (e) {
        result = (e as Error).message;
      }
      throw new Error("ROLLBACK_ON_PURPOSE");
    }, { timeout: 30_000 });
  } catch (e) {
    if (!String((e as Error).message).includes("ROLLBACK_ON_PURPOSE")) result = (e as Error).message;
  }
  return result;
}

/** one row in every content table of the case */
async function fill(caseId: bigint, opts: { sceneImage?: boolean } = {}): Promise<Ids> {
  const o: Ids = {};
  const c = caseId;
  o.p = (await prisma.persons.create({ data: { case_id: c, code: "P-01", full_name: "Culprit", person_role: "suspect" }, select: { person_id: true } })).person_id;
  o.q = (await prisma.persons.create({ data: { case_id: c, code: "P-02", full_name: "Hidden witness", person_role: "witness", is_hidden_initially: true }, select: { person_id: true } })).person_id;
  o.conn = (await prisma.person_connections.create({ data: { case_id: c, person_a_id: o.p, person_b_id: o.q, relation_label: "neighbours" }, select: { connection_id: true } })).connection_id;
  o.st = (await prisma.statements.create({ data: { case_id: c, person_id: o.p, statement_type: "suspect_initial", statement_text: "I was home." }, select: { statement_id: true } })).statement_id;
  o.rep = (await prisma.police_reports.create({ data: { case_id: c, report_type: "initial", title: "Patrol", content: "x" }, select: { report_id: true } })).report_id;
  o.obs = (await prisma.police_observations.create({ data: { case_id: c, description: "Door open" }, select: { observation_id: true } })).observation_id;
  o.post = (await prisma.social_posts.create({ data: { case_id: c, person_id: o.p, caption: "a post", code: "POST-01" }, select: { post_id: true } })).post_id;
  await prisma.social_post_tags.create({ data: { post_id: o.post, person_id: o.q } });
  o.scene = (await prisma.crime_scenes.create({
    data: { case_id: c, code: "hall", title: "Hall", image_url: opts.sceneImage === false ? null : "/media/dg-scene.jpg" }, select: { scene_id: true },
  })).scene_id;
  o.ev = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-01", title: "Knife", file_url: "/media/dg-knife.jpg" }, select: { evidence_id: true } })).evidence_id;
  o.clue = (await prisma.clues.create({ data: { case_id: c, code: "CL-01", title: "Knife", evidence_id: o.ev }, select: { clue_id: true } })).clue_id;
  const region = async (x: number) => (await prisma.image_regions.create({
    data: { case_id: c, scene_id: o.scene, region_type: "area", x, y: 0.1, w: 0.2, h: 0.2, clue_id: o.clue, observed_details: "A knife." }, select: { region_id: true },
  })).region_id;
  o.r1 = await region(0.1);
  o.r2 = await region(0.5);
  o.rule = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: o.clue, unlock_person_id: o.q }, select: { rule_id: true } })).rule_id;
  o.cmp = (await prisma.comparison_rules.create({ data: { case_id: c, region_a_id: o.r1, region_b_id: o.r2, result_clue_id: o.clue }, select: { rule_id: true } })).rule_id;
  o.know = (await prisma.character_knowledge.create({ data: { person_id: o.p, fact_text: "Hid the knife", disclosure: "free" }, select: { knowledge_id: true } })).knowledge_id;
  await prisma.case_solutions.create({ data: { case_id: c, solution_narrative: "The culprit did it." } });
  await prisma.solution_culprits.create({ data: { case_id: c, person_id: o.p } });
  await prisma.solution_timeline.create({ data: { case_id: c, seq: 1, title: "The knife", match_clue_id: o.clue } });
  await prisma.solution_clues.create({ data: { case_id: c, clue_id: o.clue, importance: "critical" } });
  await prisma.solution_relationships.create({ data: { case_id: c, from_person_id: o.p, to_person_id: o.q, relation_type: "knows" } });
  return o;
}

async function makeCase(k: string): Promise<bigint> {
  cases[k] = (await prisma.cases.create({
    data: { case_number: NUM(k), title: `Draft guard ${k}`, case_type: "theft", created_by: need(users, "admin") }, select: { case_id: true },
  })).case_id;
  return cases[k];
}

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { opened, open };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** "pending" if p has not settled after ms */
const stateAfter = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "settled", () => "settled"), sleep(ms).then(() => "pending")]);

/** a publish that is in progress: holds the lock and the new status, not committed until released */
function publishInProgress(caseId: bigint, release: Promise<void>, locked: () => void) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM cases WHERE case_id = ${caseId} FOR UPDATE`;
    await tx.$executeRaw`SELECT set_config('qadiya.publish_checked', ${String(caseId)}, true)`;   // as publishCase does (v4.10)
    await tx.cases.update({ where: { case_id: caseId }, data: { publish_status: "published" } });
    locked();
    await release;
  }, { timeout: 60_000 });
}

beforeAll(async () => {
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 90, g: 60, b: 30 } } }).jpeg().toBuffer();
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `dg_${RUN.toLowerCase()}_${k}`;
    users[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(users[k]), role });
  }
  for (const k of ["pub", "draft", "files", "edit1st", "pub1st", "sql", "race", "twice"]) {
    await makeCase(k);
    content[k] = await fill(cases[k], { sceneImage: k !== "edit1st" });
  }
  await publishFixtures(need(cases, "pub"));
  expect((await request(app).post(`/api/cases/${cases.pub}/open`).set(auth("player"))).status).toBe(200);
}, 240_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-DG-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `dg_${RUN.toLowerCase()}_` } } });
  const left = await prisma.cases.count({ where: { case_number: { startsWith: "TEST-DG-", endsWith: `-${RUN}` } } });
  if (left !== 0) throw new Error("cleanup left cases behind");
}, 90_000);

/* ------------------------------------------------------------------ the API */
describe("admin routes on a published case: 409, nothing changes", () => {
  it("media (one file, bulk, remove), regions (scene, exhibit), publish again and delete are all refused", T, async () => {
    const c = need(cases, "pub");
    const o = content.pub;
    const regionsBefore = await prisma.image_regions.count({ where: { case_id: c } });
    const save = vi.spyOn(storage, "save");
    const replies = [
      await request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin")).attach("file", jpeg, "cover.jpg"),
      await request(app).put(`/api/admin/cases/${c}/media/person/${o.p}`).set(auth("admin")).attach("file", jpeg, "P-01.jpg"),
      await request(app).post(`/api/admin/cases/${c}/media/bulk`).set(auth("admin")).attach("files", jpeg, "E-01.jpg"),
      await request(app).delete(`/api/admin/cases/${c}/media/evidence/${o.ev}`).set(auth("admin")),
      // Mayar's regions editor: no check of its own yet, the database refuses it (v4.9) → 409
      await request(app).put(`/api/admin/analysis/scenes/${o.scene}/regions`).set(auth("admin")).send({ regions: [] }),
      await request(app).put(`/api/admin/analysis/evidence/${o.ev}/regions`).set(auth("admin"))
        .send({ regions: [{ region_type: "object", x: 0.1, y: 0.1, w: 0.2, h: 0.2, title: "new", clue_id: String(o.clue) }] }),
      await request(app).post(`/api/admin/cases/${c}/publish`).set(auth("admin")),
      await request(app).delete(`/api/admin/cases/${c}`).set(auth("admin")),
    ];
    const stored = save.mock.calls.length;                                   // read before restore (it clears the record)
    save.mockRestore();
    for (const [i, r] of replies.entries()) {
      expect(r.status, `request ${i}: ${JSON.stringify(r.body)}`).toBe(409);
      expect(r.body.error.code, `request ${i}`).toBe("NOT_A_DRAFT");
    }
    expect(stored).toBe(0);                                                  // refused before any file was stored
    expect(await prisma.image_regions.count({ where: { case_id: c } })).toBe(regionsBefore);
    const kase = await prisma.cases.findUniqueOrThrow({ where: { case_id: c }, select: { publish_status: true, cover_image_url: true } });
    expect(kase).toEqual({ publish_status: "published", cover_image_url: null });
    expect((await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: o.ev } })).file_url).toBe("/media/dg-knife.jpg");
  });

  it("404 for a missing case, scene or exhibit", T, async () => {
    expect((await request(app).post(`/api/admin/cases/999999999999/publish`).set(auth("admin"))).status).toBe(404);
    expect((await request(app).delete(`/api/admin/cases/999999999999`).set(auth("admin"))).status).toBe(404);
    expect((await request(app).put(`/api/admin/cases/999999999999/media/cover/999999999999`).set(auth("admin")).attach("file", jpeg, "cover.jpg")).status).toBe(404);
    expect((await request(app).put(`/api/admin/analysis/scenes/999999999999/regions`).set(auth("admin")).send({ regions: [] })).status).toBe(404);
  });

  it("a player gets 403 and no token 401 on every admin write", T, async () => {
    const c = need(cases, "draft");
    const o = content.draft;
    const calls = (h: Record<string, string>) => [
      request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(h).attach("file", jpeg, "cover.jpg"),
      request(app).post(`/api/admin/cases/${c}/media/bulk`).set(h).attach("files", jpeg, "cover.jpg"),
      request(app).delete(`/api/admin/cases/${c}/media/cover/${c}`).set(h),
      request(app).put(`/api/admin/analysis/scenes/${o.scene}/regions`).set(h).send({ regions: [] }),
      request(app).put(`/api/admin/analysis/evidence/${o.ev}/regions`).set(h).send({ regions: [] }),
      request(app).post(`/api/admin/cases/${c}/publish`).set(h),
      request(app).delete(`/api/admin/cases/${c}`).set(h),
    ];
    for (const r of await Promise.all(calls(auth("player")))) expect(r.status).toBe(403);
    for (const r of await Promise.all(calls({}))) expect(r.status).toBe(401);
    expect(await prisma.image_regions.count({ where: { case_id: c } })).toBe(2);
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: c } })).publish_status).toBe("draft");
  });
});

describe("admin routes on a draft: they work, then the publish freezes it", () => {
  it("regions and media change, the case publishes, then the same change is 409", T, async () => {
    const c = need(cases, "draft");
    const o = content.draft;
    const region = { region_id: String(o.r1), region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, title: "Knife", description: "Under the sofa", clue_id: String(o.clue) };
    const keep = { region_id: String(o.r2), region_type: "area", x: 0.5, y: 0.1, w: 0.2, h: 0.2, title: "Knife", clue_id: String(o.clue) };
    expect((await request(app).put(`/api/admin/analysis/scenes/${o.scene}/regions`).set(auth("admin")).send({ regions: [region, keep] })).status).toBe(200);
    const cover = await request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin")).attach("file", jpeg, "cover.jpg");
    expect(cover.status).toBe(200);

    const pub = await request(app).post(`/api/admin/cases/${c}/publish`).set(auth("admin"));
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.publish_status).toBe("published");

    const again = await request(app).put(`/api/admin/analysis/scenes/${o.scene}/regions`).set(auth("admin")).send({ regions: [{ ...region, title: "Changed" }, keep] });
    expect(again.status).toBe(409);
    expect((await prisma.image_regions.findUniqueOrThrow({ where: { region_id: o.r1 } })).observed_details).toBe("Knife. Under the sofa");
    expect((await request(app).delete(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin"))).status).toBe(409);
    const stored = (await prisma.cases.findUniqueOrThrow({ where: { case_id: c } })).cover_image_url!;
    expect(existsSync(path.join(uploadDir, stored.replace("/media/", "")))).toBe(true);   // a published case's file stays
  });
});

/* ------------------------------------------------------- the database (v4.9) */
describe("the database refuses any change to a published case (rolled back every time)", () => {
  const frozen = /QD_NOT_A_DRAFT/;

  it("the case row: costs, initial points, title, back to draft, delete", T, async () => {
    const c = need(cases, "pub");
    for (const set of ["cost_confront = 9", "cost_start_interview = 0", "initial_points = 999", "title = 'x'", "cover_image_url = '/media/x.jpg'",
                       "publish_status = 'draft'", "updated_at = now()"])
      expect(await tryInRollback(`UPDATE cases SET ${set} WHERE case_id = ${c}`), set).toMatch(frozen);
    expect(await tryInRollback(`DELETE FROM cases WHERE case_id = ${c}`)).toMatch(/cannot be deleted/);
    await expect(prisma.cases.delete({ where: { case_id: c } })).rejects.toThrow(frozen);
    await expect(prisma.cases.deleteMany({ where: { case_id: c } })).rejects.toThrow(frozen);
  });

  it("every content table: UPDATE, DELETE and INSERT", T, async () => {
    const c = need(cases, "pub");
    const o = content.pub;
    // [table, a column to set to itself (a no-op is refused too), the row]
    const rows: [string, string, string][] = [
      ["persons", "full_name", `person_id = ${o.p}`], ["person_connections", "relation_label", `connection_id = ${o.conn}`],
      ["statements", "statement_text", `statement_id = ${o.st}`], ["police_reports", "title", `report_id = ${o.rep}`],
      ["police_observations", "description", `observation_id = ${o.obs}`], ["social_posts", "caption", `post_id = ${o.post}`],
      ["social_post_tags", "person_id", `post_id = ${o.post}`], ["crime_scenes", "title", `scene_id = ${o.scene}`],
      ["evidence_items", "title", `evidence_id = ${o.ev}`], ["clues", "title", `clue_id = ${o.clue}`],
      ["image_regions", "x", `region_id = ${o.r1}`], ["unlock_rules", "notify_message", `rule_id = ${o.rule}`],
      ["comparison_rules", "result_clue_id", `rule_id = ${o.cmp}`], ["character_knowledge", "fact_text", `knowledge_id = ${o.know}`],
      ["case_solutions", "solution_narrative", `case_id = ${c}`], ["solution_culprits", "person_id", `case_id = ${c}`],
      ["solution_timeline", "title", `case_id = ${c}`], ["solution_clues", "importance", `case_id = ${c}`],
      ["solution_relationships", "relation_type", `case_id = ${c}`],
    ];
    for (const [t, col, where] of rows) {
      expect(await tryInRollback(`UPDATE ${t} SET ${col} = ${col} WHERE ${where}`), `update ${t}`).toMatch(frozen);
      expect(await tryInRollback(`DELETE FROM ${t} WHERE ${where}`), `delete ${t}`).toMatch(frozen);
    }
    for (const sql of [
      `INSERT INTO persons (case_id, full_name, person_role) VALUES (${c}, 'new', 'witness')`,
      `INSERT INTO clues (case_id, code, title) VALUES (${c}, 'CL-NEW', 'new')`,
      `INSERT INTO unlock_rules (case_id, trigger_type, trigger_clue_id, unlock_person_id) VALUES (${c}, 'clue_found', ${o.clue}, ${o.p})`,
      `INSERT INTO image_regions (case_id, scene_id, region_type, x, y, w, h) VALUES (${c}, ${o.scene}, 'area', 0.7, 0.7, 0.1, 0.1)`,
      `INSERT INTO evidence_items (case_id, origin_type, media_type, code, title) VALUES (${c}, 'police', 'object', 'E-99', 'new')`,
      `INSERT INTO character_knowledge (person_id, fact_text, disclosure) VALUES (${o.p}, 'new', 'free')`,
      `INSERT INTO social_post_tags (post_id, person_id) VALUES (${o.post}, ${o.p})`,
    ]) expect(await tryInRollback(sql), sql).toMatch(frozen);
    // moving a row out of the published case (into a draft) is a change of the published case too, and into it
    // (a report has no other reference, so this is v4.9 alone and not the cross-case check)
    expect(await tryInRollback(`UPDATE police_reports SET case_id = ${need(cases, "race")} WHERE report_id = ${o.rep}`)).toMatch(frozen);
    expect(await tryInRollback(`UPDATE police_reports SET case_id = ${c} WHERE report_id = ${content.race.rep}`)).toMatch(frozen);
  });

  it("TRUNCATE of the cases or a content table is refused while a case is published", T, async () => {
    // A real TRUNCATE would wait for a lock on whole tables the other test files are using (and stall
    // or deadlock them), so the trigger function is run on a temporary table, and pg_trigger shows it is
    // on every real table. Both are inside a transaction that is rolled back.
    expect(await tryInRollback(
      `CREATE TEMP TABLE dg_truncate_probe (x INT) ON COMMIT DROP`,
      `CREATE TRIGGER frz_truncate BEFORE TRUNCATE ON dg_truncate_probe FOR EACH STATEMENT EXECUTE FUNCTION trg_no_truncate_published()`,
      `TRUNCATE dg_truncate_probe`)).toMatch(/QD_NOT_A_DRAFT.*cannot be truncated while a case is published/);
    const on = await prisma.$queryRaw<{ relname: string }[]>`
      SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE t.tgname = 'frz_truncate' AND t.tgenabled <> 'D' AND (t.tgtype & 32) <> 0 ORDER BY 1`;
    expect(on.map((r) => r.relname)).toEqual([
      "case_solutions", "cases", "character_knowledge", "clues", "comparison_rules", "crime_scenes", "evidence_items", "image_regions",
      "person_connections", "persons", "police_observations", "police_reports", "social_post_tags", "social_posts", "solution_clues",
      "solution_culprits", "solution_relationships", "solution_timeline", "statements", "unlock_rules"]);
  });

  it("a case is born a draft; a draft only publishes; archived is frozen too", T, async () => {
    const pub = need(cases, "pub");
    const draft = need(cases, "race");
    expect(await tryInRollback(`INSERT INTO cases (case_number, title, case_type, created_by, publish_status) VALUES ('${NUM("born")}', 'x', 'theft', ${users.admin}, 'published')`)).toMatch(frozen);
    expect(await tryInRollback(`UPDATE cases SET publish_status = 'archived' WHERE case_id = ${draft}`)).toMatch(/can only be published/);
    // published → archived is the one change (and nothing else with it)
    expect(await tryInRollback(`UPDATE cases SET publish_status = 'archived', updated_at = now() WHERE case_id = ${pub}`)).toBe("allowed");
    expect(await tryInRollback(`UPDATE cases SET publish_status = 'archived', cost_confront = 0 WHERE case_id = ${pub}`)).toMatch(frozen);
    const archived = `UPDATE cases SET publish_status = 'archived' WHERE case_id = ${pub}`;
    for (const then of [`UPDATE cases SET publish_status = 'published' WHERE case_id = ${pub}`, `UPDATE cases SET publish_status = 'draft' WHERE case_id = ${pub}`,
                        `UPDATE cases SET title = 'x' WHERE case_id = ${pub}`, `DELETE FROM cases WHERE case_id = ${pub}`,
                        `DELETE FROM unlock_rules WHERE case_id = ${pub}`, `UPDATE image_regions SET x = 0.2 WHERE case_id = ${pub}`])
      expect(await tryInRollback(archived, then), then).toMatch(frozen);
  });

  it("the only way around: the test branch's cleanup role, only for TEST- cases, and only cases", T, async () => {
    // a published case that is not numbered TEST-: the cleanup role cannot delete it either
    const other = `GD-${RUN}`;
    expect(await tryInRollback(
      `INSERT INTO cases (case_number, title, case_type, created_by) VALUES ('${other}', 'x', 'theft', ${users.admin})`,
      `SELECT set_config('qadiya.publish_checked', (SELECT case_id::text FROM cases WHERE case_number = '${other}'), true)`,
      `UPDATE cases SET publish_status = 'published' WHERE case_number = '${other}'`,
      `SET LOCAL ROLE qadiya_test_cleanup`,
      `DELETE FROM cases WHERE case_number = '${other}'`)).toMatch(/cannot be deleted/);
    // the role can delete cases and nothing else
    for (const sql of [`DELETE FROM unlock_rules WHERE case_id = ${cases.race}`, `UPDATE cases SET title = 'x' WHERE case_id = ${cases.race}`,
                       `SELECT 1 FROM persons LIMIT 1`])
      expect(await tryInRollback(`SET LOCAL ROLE qadiya_test_cleanup`, sql), sql).toMatch(/permission denied/);
    // triggers cannot be switched off by the app's role for a session
    expect(await tryInRollback(`SET LOCAL session_replication_role = replica`)).toMatch(/permission denied/);
    // the app never uses the cleanup role
    const src = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((d) => d.isDirectory() ? (d.name === "generated" ? [] : src(path.join(dir, d.name))) : [path.join(dir, d.name)]);
    for (const f of src("src")) expect(readFileSync(f, "utf8").includes("qadiya_test_cleanup"), f).toBe(false);
  });

  it("a player's own evidence on a published case is created and updated as before; its owner columns stay fixed", T, async () => {
    const c = need(cases, "pub");
    const progress = (await prisma.case_progress.findUniqueOrThrow({ where: { case_id_user_id: { case_id: c, user_id: need(users, "player") } }, select: { progress_id: true } })).progress_id;
    const f = await createFinding({ progressId: progress, caseId: c, title: "My finding", description: null, mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual" });
    await prisma.evidence_items.update({ where: { evidence_id: f.evidenceId }, data: { title: "My finding (renamed)", status: "logged" } });
    expect((await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: f.evidenceId } })).title).toBe("My finding (renamed)");
    for (const set of ["origin_type = 'police'", "progress_id = NULL", `case_id = ${cases.race}`])
      expect(await tryInRollback(`UPDATE evidence_items SET ${set} WHERE evidence_id = ${f.evidenceId}`), set).not.toBe("allowed");
  });
});

/* ------------------------------------------------------------ at the same moment */
describe("a write and a publish at the same moment", () => {
  it("the write holds the lock first: the publish waits, then checks the case with the write in it", T, async () => {
    const c = need(cases, "edit1st");                 // its scene has no image: alone, publish is 422
    const release = gate();
    const writing = gate();
    const edit = withDraftCase(c, async (tx) => {
      await tx.crime_scenes.update({ where: { scene_id: content.edit1st.scene }, data: { image_url: "/media/dg-added.jpg" } });
      writing.open();
      await release.opened;
    });
    await writing.opened;
    const publish = request(app).post(`/api/admin/cases/${c}/publish`).set(auth("admin")).then((r) => r);
    expect(await stateAfter(publish, 2_000)).toBe("pending");                         // waiting for the lock
    release.open();
    await edit;
    const r = await publish;
    expect(r.status, JSON.stringify(r.body)).toBe(200);                                  // it saw the image
  });

  it("the publish holds the lock first: the media upload waits, then is 409, and leaves no file behind", T, async () => {
    const c = need(cases, "pub1st");
    const release = gate();
    const locked = gate();
    const save = vi.spyOn(storage, "save");
    const publishing = publishInProgress(c, release.opened, locked.open);
    await locked.opened;
    const upload = request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin")).attach("file", jpeg, "cover.jpg").then((r) => r);
    expect(await stateAfter(upload, 2_000)).toBe("pending");
    release.open();
    await publishing;
    const r = await upload;
    const keys = await Promise.all(save.mock.results.map(async (x) => (await x.value).key as string));   // before restore
    save.mockRestore();
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.error.code).toBe("NOT_A_DRAFT");
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: c } })).cover_image_url).toBeNull();
    expect(keys.length).toBeGreaterThan(0);                                              // the file was stored while it waited …
    for (const k of keys) expect(existsSync(path.join(uploadDir, k)), k).toBe(false);      // … and removed
  });

  it("a direct SQL write (not through the API) waits for the publish too, then is refused", T, async () => {
    const c = need(cases, "sql");
    const release = gate();
    const locked = gate();
    const publishing = publishInProgress(c, release.opened, locked.open);
    await locked.opened;
    const insert = prisma.$executeRawUnsafe(`INSERT INTO clues (case_id, code, title) VALUES (${c}, 'CL-LATE', 'late')`).then(() => "allowed", (e: Error) => e.message);
    expect(await stateAfter(insert, 2_000)).toBe("pending");                          // FOR SHARE waits for the publish
    release.open();
    await publishing;
    expect(await insert).toMatch(/QD_NOT_A_DRAFT/);
    expect(await prisma.clues.count({ where: { case_id: c, code: "CL-LATE" } })).toBe(0);
  });

  it("publish and delete at once: exactly one of them happens", T, async () => {
    const c = need(cases, "race");
    const [pub, del] = await Promise.all([
      request(app).post(`/api/admin/cases/${c}/publish`).set(auth("admin")),
      request(app).delete(`/api/admin/cases/${c}`).set(auth("admin")),
    ]);
    const exists = await prisma.cases.findUnique({ where: { case_id: c }, select: { publish_status: true } });
    if (pub.status === 200) {
      expect(del.status).toBe(409);
      expect(exists?.publish_status).toBe("published");
    } else {
      expect(del.status).toBe(204);
      expect([404, 409]).toContain(pub.status);
      expect(exists).toBeNull();
    }
  });

  it("two publishes at once: one 200, the other 409", T, async () => {
    const c = need(cases, "twice");
    const rs = await Promise.all([1, 2].map(() => request(app).post(`/api/admin/cases/${c}/publish`).set(auth("admin"))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

/* ---------------------------------------------------------------- the files */
describe("files of a draft: nothing orphaned, nothing in use deleted", () => {
  it("a replaced or removed file goes only when no row uses it; a deleted draft removes its own files", T, async () => {
    const c = need(cases, "files");
    const fileOf = (url: string) => path.join(uploadDir, url.replace("/media/", ""));
    const coverOf = async () => (await prisma.cases.findUniqueOrThrow({ where: { case_id: c } })).cover_image_url!;

    expect((await request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin")).attach("file", jpeg, "cover.jpg")).status).toBe(200);
    const first = await coverOf();
    await prisma.persons.update({ where: { person_id: content.files.p }, data: { photo_url: first } });   // the same file used twice
    expect((await request(app).put(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin")).attach("file", jpeg, "cover.jpg")).status).toBe(200);
    const second = await coverOf();
    expect(second).not.toBe(first);
    expect(existsSync(fileOf(first))).toBe(true);                                       // still the person's photo
    expect((await request(app).delete(`/api/admin/cases/${c}/media/cover/${c}`).set(auth("admin"))).status).toBe(204);
    expect(existsSync(fileOf(second))).toBe(false);                                     // nobody uses it
    expect(existsSync(fileOf(first))).toBe(true);

    expect((await request(app).delete(`/api/admin/cases/${c}`).set(auth("admin"))).status).toBe(204);
    expect(await prisma.cases.count({ where: { case_id: c } })).toBe(0);
    expect(existsSync(fileOf(first))).toBe(false);                                      // the photo went with its draft
  });
});
