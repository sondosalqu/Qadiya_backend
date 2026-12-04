import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";

/* Migration v4.8 on the Neon test branch: the points ledger (progress_activity) cannot be erased,
   while deleting a case, a draft or a user still works. Every destructive attempt runs inside a
   transaction that is always rolled back, so even without v4.8 nothing would be lost. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };

const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => {
  const v = ids[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);   // never an undefined filter
  return v;
};

/** runs the setup statements, then sql, inside a transaction that is always rolled back; "allowed" or the error message */
async function tryInRollback(sql: string, ...setup: string[]): Promise<string> {
  let result = "allowed";
  try {
    await prisma.$transaction(async (tx) => {
      try {
        for (const s of setup) await tx.$executeRawUnsafe(s);
        await tx.$executeRawUnsafe(sql);
      } catch (e) {
        result = (e as Error).message;
      }
      throw new Error("ROLLBACK_ON_PURPOSE");
    });
  } catch (e) {
    if (!String((e as Error).message).includes("ROLLBACK_ON_PURPOSE")) result = (e as Error).message;
  }
  return result;
}

const ledgerOf = (k: string) => prisma.progress_activity.count({ where: { progress_id: need(k) } });

async function player(k: string, caseKey: string) {
  const name = `lg_${RUN.toLowerCase()}_${k}`;
  ids[`u_${k}`] = (await prisma.users.create({
    data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "investigator", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  ids[k] = (await prisma.case_progress.create({ data: { case_id: need(caseKey), user_id: ids[`u_${k}`], points_remaining: 100 }, select: { progress_id: true } })).progress_id;
  await prisma.progress_activity.createMany({
    data: [1, 2].map((i) => ({ progress_id: need(k), action_type: "save_finding", points_delta: 0, points_after: 100, description: `entry ${i}` })),
  });
}

beforeAll(async () => {
  // v4.8 must be on the test branch, or these tests would say nothing
  const triggers = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE NOT t.tgisinternal AND t.tgname IN ('ro_ledger_delete', 'ro_ledger_truncate', 'ro_progress_delete')`;
  if (triggers[0].n !== 3) throw new Error("migration v4.8 is not applied on the test branch");

  const admin = `lg_${RUN.toLowerCase()}_admin`;
  ids.admin = (await prisma.users.create({
    data: { full_name: admin, username: admin, email: `${admin}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  tok.admin = signToken({ sub: String(ids.admin), role: "admin" });
  for (const k of ["case", "other", "draft"])
    ids[k] = (await prisma.cases.create({
      data: { case_number: `TEST-LG-${k}-${RUN}`, title: "Ledger", case_type: "theft", created_by: need("admin"), publish_status: "draft" },
      select: { case_id: true },
    })).case_id;
  await player("a", "case");
  await player("b", "case");
  await player("gone", "other");
  await player("draftPlayer", "draft");
  // a ledger row pointing to an exhibit of the draft (only a draft's exhibit can still be deleted: v4.9)
  ids.ev = (await prisma.evidence_items.create({ data: { case_id: need("draft"), origin_type: "police", media_type: "object", code: "E-01", title: "Knife" }, select: { evidence_id: true } })).evidence_id;
  await prisma.progress_activity.create({ data: { progress_id: need("draftPlayer"), action_type: "save_finding", points_delta: 0, points_after: 100, ref_evidence_id: need("ev"), description: "points to E-01" } });
  await publishFixtures(need("case"), need("other"));
}, 120_000);

afterAll(async () => {
  // the normal cleanup must keep working with v4.8: cases and users go, their ledgers with them
  await purgeTestCases({ numbers: ["case", "other", "draft"].map((k) => `TEST-LG-${k}-${RUN}`) });
  await prisma.users.deleteMany({ where: { username: { startsWith: `lg_${RUN.toLowerCase()}_` } } });
  const left = await prisma.cases.count({ where: { case_number: { endsWith: `-${RUN}`, startsWith: "TEST-LG-" } } });
  if (left !== 0) throw new Error("cleanup left cases behind");
}, 60_000);

describe("the ledger cannot be erased", () => {
  it("a direct DELETE of a ledger row is refused (one row, all rows, through Prisma too)", T, async () => {
    expect(await tryInRollback(`DELETE FROM progress_activity WHERE progress_id = ${need("a")}`)).toMatch(/append-only/);
    expect(await tryInRollback(`DELETE FROM progress_activity`)).toMatch(/append-only/);
    await expect(prisma.progress_activity.deleteMany({ where: { progress_id: need("a") } })).rejects.toThrow(/append-only/);
    expect(await ledgerOf("a")).toBe(2);
  });

  it("TRUNCATE is refused (the trigger is on the ledger, for TRUNCATE ... CASCADE too)", T, async () => {
    // a real TRUNCATE would wait for a lock on the whole ledger while the other test files write to it
    // (and stall or deadlock them): the trigger function runs on a temporary table, in a rolled-back
    // transaction, and pg_trigger shows it is on progress_activity (a CASCADE from case_progress fires it too)
    expect(await tryInRollback(`TRUNCATE lg_truncate_probe`,
      `CREATE TEMP TABLE lg_truncate_probe (x INT) ON COMMIT DROP`,
      `CREATE TRIGGER t BEFORE TRUNCATE ON lg_truncate_probe FOR EACH STATEMENT EXECUTE FUNCTION trg_ledger_no_truncate()`)).toMatch(/cannot be truncated/);
    const t = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relname = 'progress_activity' AND t.tgname = 'ro_ledger_truncate' AND t.tgenabled <> 'D'
         AND (t.tgtype & 32) <> 0`;                                    // 32 = TRUNCATE trigger
    expect(t[0].n).toBe(1);
    expect(await ledgerOf("a")).toBe(2);
  });

  it("deleting a player's progress on its own is refused (it would erase the ledger)", T, async () => {
    expect(await tryInRollback(`DELETE FROM case_progress WHERE progress_id = ${need("a")}`)).toMatch(/cannot be deleted on its own/);
    await expect(prisma.case_progress.delete({ where: { progress_id: need("b") } })).rejects.toThrow(/cannot be deleted on its own/);
    expect(await ledgerOf("a")).toBe(2);
    expect(await ledgerOf("b")).toBe(2);
  });

  it("a ledger row cannot be changed; clearing its reference (ON DELETE SET NULL) is allowed", T, async () => {
    for (const set of ["points_delta = -50", "points_after = 999", "description = 'changed'", "action_type = 'confront'", "progress_id = progress_id + 0, points_delta = -1"])
      expect(await tryInRollback(`UPDATE progress_activity SET ${set} WHERE progress_id = ${need("a")}`), set).toMatch(/append-only/);
    // pointing a cleared reference at another record is a change too
    expect(await tryInRollback(`UPDATE progress_activity SET ref_evidence_id = ${need("ev")} WHERE progress_id = ${need("draftPlayer")} AND ref_evidence_id IS NULL`)).toMatch(/append-only/);
    // deleting the record a ledger row points to: the row stays, its reference becomes NULL (it failed before v4.8)
    await prisma.evidence_items.delete({ where: { evidence_id: need("ev") } });
    const row = await prisma.progress_activity.findFirstOrThrow({ where: { progress_id: need("draftPlayer"), description: "points to E-01" } });
    expect(row.ref_evidence_id).toBeNull();
    expect(row.points_after).toBe(100);
    expect(await ledgerOf("draftPlayer")).toBe(3);
  });

  it("no player route deletes points: there is no DELETE on /points", T, async () => {
    const t = signToken({ sub: String(need("u_a")), role: "investigator" });
    expect((await request(app).delete(`/api/cases/${need("case")}/points`).set({ Authorization: `Bearer ${t}` })).status).toBe(404);
    expect(await ledgerOf("a")).toBe(2);
  });
});

describe("what must still delete", () => {
  it("deleting a user removes his progress and its ledger", T, async () => {
    const progress = need("b");
    await prisma.users.delete({ where: { user_id: need("u_b") } });
    expect(await prisma.case_progress.count({ where: { progress_id: progress } })).toBe(0);
    expect(await prisma.progress_activity.count({ where: { progress_id: progress } })).toBe(0);
  });

  it("a published case is not deleted by the app's role; the test cleanup role deletes it with its players' progress and ledgers", T, async () => {
    const progress = need("gone");
    await expect(prisma.cases.delete({ where: { case_id: need("other") } })).rejects.toThrow(/QD_NOT_A_DRAFT.*cannot be deleted/);
    expect(await prisma.progress_activity.count({ where: { progress_id: progress } })).toBe(2);
    expect(await purgeTestCases({ numbers: [`TEST-LG-other-${RUN}`] })).toBe(1);
    expect(await prisma.case_progress.count({ where: { progress_id: progress } })).toBe(0);
    expect(await prisma.progress_activity.count({ where: { progress_id: progress } })).toBe(0);
  });

  it("the admin's DELETE of a draft still works (its progress and ledger go with it)", T, async () => {
    const progress = need("draftPlayer");
    const r = await request(app).delete(`/api/admin/cases/${need("draft")}`).set({ Authorization: `Bearer ${tok.admin}` });
    expect(r.status).toBeLessThan(300);
    expect(await prisma.cases.count({ where: { case_id: need("draft") } })).toBe(0);
    expect(await prisma.progress_activity.count({ where: { progress_id: progress } })).toBe(0);
  });
});
