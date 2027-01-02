import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { requirePlayerProgress } from "../../src/services/player-access.service.js";
import { spend } from "../../src/services/points.service.js";

/* Investigation Points, on the Neon test branch: each player's own balance from the case's costs,
   spent only through qd_spend_points (once per key, never below zero, also under parallel requests),
   and nothing of another player or of the solution in the answer. Builds its own case, deletes it. */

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
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const get = (who: string, caseKey = "case") => request(app).get(`/api/cases/${need(caseKey)}/points`).set(auth(who));
const scope = (who: string) => requirePlayerProgress(need(who), need("case"));
const balance = async (who: string) => (await get(who)).body.points_remaining as number;
const ledgerCount = async (who: string) => prisma.progress_activity.count({ where: { progress_id: (await scope(who)).progressId } });

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `pt_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }
  // the case's own budget and costs (not the defaults), to see they come from the case
  ids.case = (await prisma.cases.create({
    data: { case_number: `TEST-PT-${RUN}`, title: "Points", case_type: "theft", created_by: need("admin"), publish_status: "draft",
            initial_points: 20, cost_start_interview: 4, cost_confront: 3, cost_visual_comparison: 6, cost_advanced_enhance: 2 },
    select: { case_id: true },
  })).case_id;
  ids.draft = (await prisma.cases.create({
    data: { case_number: `TEST-PT-D-${RUN}`, title: "Draft", case_type: "theft", created_by: need("admin") }, select: { case_id: true },
  })).case_id;
  await publishFixtures(need("case"));   // filled as a draft, then published (v4.9)
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${need("case")}/open`).set(auth(who))).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [`TEST-PT-${RUN}`, `TEST-PT-D-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `pt_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("reading the balance", () => {
  it("401 / 403 / 404 / 422 like the other player routes", T, async () => {
    expect((await request(app).get(`/api/cases/${need("case")}/points`)).status).toBe(401);
    expect((await get("c")).status).toBe(403);
    expect((await get("a", "draft")).status).toBe(404);
    expect((await request(app).get(`/api/cases/abc/points`).set(auth("a"))).status).toBe(422);
  });

  it("starts from the case's own budget and shows the case's costs", T, async () => {
    const r = await get("a");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      points_remaining: 20, initial_points: 20,
      costs: { start_interview: 4, confront: 3, visual_comparison: 6, advanced_enhance: 2 },
      activity: [],
    });
  });

  it("a progress_id in the query changes nothing: always the token's player", T, async () => {
    const pb = (await scope("b")).progressId;
    const r = await request(app).get(`/api/cases/${need("case")}/points?progress_id=${pb}`).set(auth("a"));
    expect(r.body.points_remaining).toBe(await balance("a"));
  });
});

describe("spending (qd_spend_points through points.service)", () => {
  it("charges the case's cost and writes one ledger entry", T, async () => {
    const after = await spend(await scope("a"), "confront", `t-${RUN}-1`, "Confronted someone");
    expect(after).toBe(17);
    const r = (await get("a")).body;
    expect(r.points_remaining).toBe(17);
    expect(r.activity).toEqual([expect.objectContaining({ action: "confront", points_delta: -3, points_after: 17, description: "Confronted someone" })]);
  });

  it("the same key never charges twice (a retry gets the same answer)", T, async () => {
    const s = await scope("a");
    const before = await ledgerCount("a");
    expect(await spend(s, "confront", `t-${RUN}-1`)).toBe(17);
    expect(await spend(s, "confront", `t-${RUN}-1`)).toBe(17);
    expect(await balance("a")).toBe(17);
    expect(await ledgerCount("a")).toBe(before);
  });

  it("a key used for another action is 409 and charges nothing", T, async () => {
    await expect(spend(await scope("a"), "start_interview", `t-${RUN}-1`)).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(await balance("a")).toBe(17);
  });

  it("parallel requests with the same key charge once", T, async () => {
    const s = await scope("a");
    const before = await ledgerCount("a");
    const results = await Promise.all(Array.from({ length: 5 }, () => spend(s, "advanced_enhance", `t-${RUN}-par`)));
    expect(new Set(results)).toEqual(new Set([15]));
    expect(await balance("a")).toBe(15);
    expect(await ledgerCount("a")).toBe(before + 1);
  });

  it("parallel requests with different keys never take the balance below zero", T, async () => {
    const s = await scope("a");                                     // 15 points, cost 6: two can pass, three must fail
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => spend(s, "visual_comparison", `t-${RUN}-many-${i}`)));
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(2);
    expect(refused.every((r) => r.reason?.status === 402 && r.reason?.code === "NOT_ENOUGH_POINTS")).toBe(true);
    expect(await balance("a")).toBe(3);
  });

  it("not enough points is 402 and writes nothing", T, async () => {
    const before = await ledgerCount("a");
    await expect(spend(await scope("a"), "start_interview", `t-${RUN}-poor`)).rejects.toMatchObject({ status: 402, code: "NOT_ENOUGH_POINTS" });
    expect(await balance("a")).toBe(3);
    expect(await ledgerCount("a")).toBe(before);
  });

  it("refuses what is not a paid action or has no key", T, async () => {
    const s = await scope("a");
    await expect(spend(s, "open_container" as never, `t-${RUN}-x`)).rejects.toThrow(/not a paid action/);
    await expect(spend(s, "confront", "")).rejects.toThrow(/idempotency key/);
  });
});

describe("another player", () => {
  it("B keeps his own balance and never sees A's ledger", T, async () => {
    const b = (await get("b")).body;
    expect(b.points_remaining).toBe(20);
    expect(b.activity).toEqual([]);
    await spend(await scope("b"), "confront", `t-${RUN}-b`);
    expect(await balance("b")).toBe(17);
    expect(await balance("a")).toBe(3);                              // A unchanged by B's spending
  });

  it("the ledger never shows idempotency keys or record ids (a key can carry a clue id)", T, async () => {
    const s = await scope("a");
    await prisma.progress_activity.create({
      data: { progress_id: s.progressId, action_type: "open_container", points_delta: 0, points_after: 3,
              description: "Opened USB stick", idempotency_key: `open_container:987654321` },
    });
    const all = JSON.stringify((await get("a")).body);
    expect(all).toContain("Opened USB stick");
    for (const leak of ["987654321", "idempotency", "open_container:", `t-${RUN}`, "ref_evidence", "progress_id"])
      expect(all, leak).not.toContain(leak);
  });

  it("shows only the last 20 entries, newest first", T, async () => {
    const s = await scope("b");
    for (let i = 0; i < 22; i++)
      await prisma.progress_activity.create({ data: { progress_id: s.progressId, action_type: "save_finding", points_delta: 0, points_after: 17, description: `Saved F-${i}` } });
    const act = (await get("b")).body.activity;
    expect(act).toHaveLength(20);
    expect(act[0].description).toBe("Saved F-21");
  });
});
