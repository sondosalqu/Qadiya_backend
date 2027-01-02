import type { Express } from "express";
import request from "supertest";
import { prisma } from "../../src/lib/prisma.js";

/* Test cases with migration v4.9 (Draft Only):
   - a case is created as a draft, filled, then published with publishFixtures (the only way:
     the database refuses to create a published case or to change one);
   - a published case cannot be deleted by the app's role. The tests clean up with the test
     branch's own role qadiya_test_cleanup (database/test-branch/qadiya_test_cleanup_role.sql),
     inside one transaction, and only cases numbered TEST-… . The app never uses that role. */

/** draft → published, for the fixtures (the API's publish step and its checks are tested on their own).
    v4.10: the database publishes only in a transaction that set qadiya.publish_checked to the case id,
    as publishCase does after its checks; a fixture does the same, one case per transaction. */
export async function publishFixtures(...caseIds: bigint[]): Promise<void> {
  if (caseIds.some((id) => typeof id !== "bigint")) throw new Error("publishFixtures: a case id is missing");
  for (const id of caseIds) {
    const n = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('qadiya.publish_checked', ${String(id)}, true)`;
      return tx.cases.updateMany({ where: { case_id: id, publish_status: "draft" }, data: { publish_status: "published" } });
    });
    if (n.count !== 1) throw new Error(`publishFixtures: case ${id} was not a draft`);
  }
}

/** Step 3.5: the publish step refuses a case whose Part B items, container files or critical clues the player
    cannot reach. For tests that publish an imported draft through the API, this gives the draft one way in:
    a visible scene "test-entry" with a key clue that reveals every hidden item, and a region on it for every
    container (so it opens) and every critical clue (so a finding can be made). Drafts only (v4.9). */
export async function makeCaseReachable(caseId: bigint): Promise<void> {
  const db = prisma;
  const scene = await db.crime_scenes.create({
    data: { case_id: caseId, code: "test-entry", title: "Test entry", image_url: "/media/test-entry.jpg", display_order: 999 },
    select: { scene_id: true },
  });
  const key = await db.clues.create({ data: { case_id: caseId, code: "CL-TEST-KEY", title: "Test key" }, select: { clue_id: true } });
  const containers = await db.clues.findMany({ where: { case_id: caseId }, select: { clue_id: true, code: true } });
  const critical = await db.solution_clues.findMany({ where: { case_id: caseId, importance: "critical" }, select: { clue_id: true } });
  const clueIds = [key.clue_id,
    ...containers.filter((c) => /^(DEV|DOC|BOOK|CCTV)-/.test(c.code)).map((c) => c.clue_id),
    ...critical.map((c) => c.clue_id)];
  let i = 0;
  for (const clue_id of [...new Set(clueIds)]) {
    const x = (i % 9) * 0.1 + 0.01, y = Math.floor(i / 9) * 0.1 + 0.01;
    i++;
    await db.image_regions.create({ data: { case_id: caseId, scene_id: scene.scene_id, region_type: "area", x, y, w: 0.05, h: 0.05, clue_id } });
  }
  const reveal = async (column: string, ids: bigint[]) => {
    for (const id of ids)
      await db.unlock_rules.create({ data: { case_id: caseId, trigger_type: "clue_found", trigger_clue_id: key.clue_id, [column]: id } as never });
  };
  const hidden = { case_id: caseId, is_hidden_initially: true };
  await reveal("unlock_person_id", (await db.persons.findMany({ where: hidden, select: { person_id: true } })).map((r) => r.person_id));
  await reveal("unlock_evidence_id", (await db.evidence_items.findMany({ where: { ...hidden, origin_type: "police" }, select: { evidence_id: true } })).map((r) => r.evidence_id));
  await reveal("unlock_statement_id", (await db.statements.findMany({ where: hidden, select: { statement_id: true } })).map((r) => r.statement_id));
  await reveal("unlock_report_id", (await db.police_reports.findMany({ where: hidden, select: { report_id: true } })).map((r) => r.report_id));
  await reveal("unlock_observation_id", (await db.police_observations.findMany({ where: hidden, select: { observation_id: true } })).map((r) => r.observation_id));
  await reveal("unlock_post_id", (await db.social_posts.findMany({ where: hidden, select: { post_id: true } })).map((r) => r.post_id));
  await reveal("unlock_scene_id", (await db.crime_scenes.findMany({ where: hidden, select: { scene_id: true } })).map((r) => r.scene_id));
  await reveal("unlock_connection_id", (await db.person_connections.findMany({ where: hidden, select: { connection_id: true } })).map((r) => r.connection_id));
}

export type CaseSelector = { numbers: string[] } | { prefix: string; suffix?: string };

/** Deletes test cases (draft or published) and, by cascade, everything of them. TEST- cases only. */
export async function purgeTestCases(sel: CaseSelector): Promise<number> {
  const numbers = "numbers" in sel ? sel.numbers : null;
  const prefix = "prefix" in sel ? sel.prefix : null;
  const suffix = "prefix" in sel ? (sel.suffix ?? "") : "";
  if (numbers ? numbers.some((n) => !n.startsWith("TEST-")) : !prefix?.startsWith("TEST-"))
    throw new Error("purgeTestCases: only TEST- cases");
  return prisma.$transaction(async (tx) => {
    // the players' interview record (sessions, messages, revealed facts, findings) goes with the case by cascade;
    // v4.10.2 checks the links between them at COMMIT, so nothing is deleted ahead of the case here
    await tx.$executeRawUnsafe("SET LOCAL ROLE qadiya_test_cleanup");
    return numbers
      ? tx.$executeRaw`DELETE FROM cases WHERE case_number = ANY(${numbers}::text[]) AND case_number LIKE 'TEST-%'`
      : tx.$executeRaw`DELETE FROM cases WHERE case_number LIKE ${`${prefix}%${suffix}`} AND case_number LIKE 'TEST-%'`;
  }, { timeout: 60_000 });
}

/** What the Characters page has for one person just after it was opened: the version of one of its two parts.
    "0…" for a person that does not exist. */
export async function knowledgeVersion(app: Express, adminToken: string, personId: bigint, part: "sheet" | "look"): Promise<string> {
  const p = await prisma.persons.findUnique({ where: { person_id: personId }, select: { case_id: true } });
  if (!p) return "0".repeat(64);
  const r = await request(app).get(`/api/admin/cases/${p.case_id}/knowledge`).set({ Authorization: `Bearer ${adminToken}` });
  return r.body.persons.find((x: { person_id: string }) => x.person_id === String(personId))[`${part}_version`];
}
