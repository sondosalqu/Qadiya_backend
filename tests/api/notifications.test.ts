import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Step 3.8 — unlock notifications: one per revealed item, only once the item is visible to THIS player,
   never another player's, never a rule / trigger / clue; markSeen marks only what the player can see.
   Builds TEST-NT-… cases on the Neon test branch and removes them at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-NT-${k}-${RUN}`;
const T = { timeout: 120_000 };
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const base = (k = "case") => `/api/cases/${need(k)}/notifications`;
const list = (who: string, k = "case") => request(app).get(base(k)).set(auth(who));
const seen = (who: string, body: object, k = "case") => request(app).post(`${base(k)}/seen`).set(auth(who)).send(body);
const progressOf = async (who: string) => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need("case"), user_id: need(`u_${who}`) } }, select: { progress_id: true } })).progress_id;
/** a rule fired for this player (what unlockByClue writes), at a given time */
const fire = async (who: string, rule: string, at: string) =>
  prisma.progress_unlocks.create({ data: { progress_id: await progressOf(who), rule_id: need(rule), unlocked_at: new Date(at) } });
const inspect = (who: string, x: number, y: number) =>
  request(app).post(`/api/scenes/${need("scene")}/inspect`).set(auth(who)).send({ x, y, tolerance: 0 });

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `nt_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  for (const k of ["case", "draft"])
    ids[k] = (await prisma.cases.create({ data: { case_number: NUM(k), title: "Notifications", case_type: "theft", created_by: need("u_admin") }, select: { case_id: true } })).case_id;
  const c = need("case");
  const mk = {
    person: async (k: string, name: string, hidden: boolean) => { ids[k] = (await prisma.persons.create({ data: { case_id: c, full_name: name, person_role: "suspect", is_hidden_initially: hidden }, select: { person_id: true } })).person_id; },
    clue: async (k: string, code: string) => { ids[k] = (await prisma.clues.create({ data: { case_id: c, code, title: code }, select: { clue_id: true } })).clue_id; },
    rule: async (k: string, clue: string, target: Record<string, bigint>, notify_message: string | null = null) => {
      ids[k] = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need(clue), notify_message, ...target }, select: { rule_id: true } })).rule_id;
    },
  };
  await mk.person("p", "Omar Khatib", false);
  await mk.person("h", "Rania Saleh", true);                                   // hidden; her statement waits for her
  ids.scene = (await prisma.crime_scenes.create({ data: { case_id: c, title: "Hall", image_url: "/media/nt-hall.jpg" }, select: { scene_id: true } })).scene_id;
  await mk.clue("k1", "CL-01");
  await mk.clue("k2", "CL-02");
  await mk.clue("k3", "CL-03");
  ids.glove = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", code: "E-02", title: "Bloody glove", is_hidden_initially: true }, select: { evidence_id: true } })).evidence_id;
  ids.st = (await prisma.statements.create({ data: { case_id: c, person_id: need("h"), statement_type: "other", title: "Second statement", statement_text: "x", is_hidden_initially: true }, select: { statement_id: true } })).statement_id;
  // a USB (open) and a laptop (locked) on the scene, each with a hidden file
  await mk.clue("usb", "DEV-USB-01");
  await mk.clue("laptop", "DEV-LAPTOP-01");
  await prisma.image_regions.create({ data: { case_id: c, scene_id: need("scene"), region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: need("usb"), observed_details: "A USB stick." } });
  await prisma.image_regions.create({ data: { case_id: c, scene_id: need("scene"), region_type: "area", x: 0.6, y: 0.6, w: 0.2, h: 0.2, clue_id: need("laptop"), observed_details: "A laptop.", revealed_text: "Sesame42" } });
  ids.usbFile = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-10", title: "Photo on the USB", is_hidden_initially: true, container_clue_id: need("usb") }, select: { evidence_id: true } })).evidence_id;
  ids.lapFile = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-11", title: "Mail on the laptop", is_hidden_initially: true, container_clue_id: need("laptop") }, select: { evidence_id: true } })).evidence_id;
  ids.report = (await prisma.police_reports.create({ data: { case_id: c, report_type: "lab", title: "USB report", content: "x", is_hidden_initially: true }, select: { report_id: true } })).report_id;

  await mk.rule("rGlove1", "k1", { unlock_evidence_id: need("glove") }, "The glove was found in the bin");
  await mk.rule("rGlove2", "k2", { unlock_evidence_id: need("glove") });      // a second rule for the same item
  await mk.rule("rSt", "k1", { unlock_statement_id: need("st") });
  await mk.rule("rH", "k3", { unlock_person_id: need("h") });
  await mk.rule("rUsbFile", "k1", { unlock_evidence_id: need("usbFile") });
  await mk.rule("rLapFile", "k1", { unlock_evidence_id: need("lapFile") });
  await mk.rule("rUsbReport", "usb", { unlock_report_id: need("report") }, "A lab report on the USB came in");   // fired by opening the USB (real path)
  // 55 hidden observations, to see that the count is over all of them and the list is cut at 50
  for (let i = 0; i < 55; i++) {
    const o = (await prisma.police_observations.create({ data: { case_id: c, description: `Observation ${i}`, is_hidden_initially: true }, select: { observation_id: true } })).observation_id;
    await mk.rule(`rObs${i}`, "k3", { unlock_observation_id: o });
  }
  await publishFixtures(c);
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
  await fire("a", "rGlove1", "2026-10-14T20:00:00Z");
  await fire("a", "rGlove2", "2026-10-14T20:05:00Z");
  await fire("a", "rSt", "2026-10-14T20:01:00Z");
  await fire("a", "rUsbFile", "2026-10-14T20:02:00Z");
  await fire("a", "rLapFile", "2026-10-14T20:03:00Z");
}, 240_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-NT-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `nt_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("what a player gets", () => {
  it("one notification per item (two rules for the glove are one), with the first rule's message; nothing waiting is shown", T, async () => {
    const r = await list("a");
    expect(r.status).toBe(200);
    expect(r.body.notifications).toEqual([expect.objectContaining({
      id: `evidence:${need("glove")}`, kind: "evidence", target_id: String(need("glove")), title: "New evidence",
      message: "The glove was found in the bin", unlocked_at: "2026-10-14T20:00:00.000Z", seen: false, screen: "EVIDENCE",
    })]);
    expect(r.body.unseen_count).toBe(1);
    const body = JSON.stringify(r.body);
    expect(body).not.toMatch(/rule_id|trigger|clue|CL-0|notify_message/);
    // the statement waits for its hidden author, the files wait for their containers to be opened
    for (const k of ["st", "usbFile", "lapFile"]) expect(body).not.toContain(`:${need(k)}"`);
  });

  it("player B gets none of A's, and cannot mark A's as seen", T, async () => {
    const r = await list("b");
    expect(r.body).toEqual({ unseen_count: 0, notifications: [] });
    const m = await seen("b", { ids: [`evidence:${need("glove")}`] });
    expect(m.status).toBe(200);
    expect(m.body).toEqual({ marked: 0, unseen_count: 0 });
    expect((await list("a")).body.unseen_count).toBe(1);
  });

  it("markSeen ignores an id the player cannot see yet, even a real one sent by hand", T, async () => {
    const m = await seen("a", { ids: [`statement:${need("st")}`, `evidence:${need("usbFile")}`, `evidence:${need("lapFile")}`, "person:999999999"] });
    expect(m.body).toEqual({ marked: 0, unseen_count: 1 });
    const rows = await prisma.progress_unlocks.findMany({ where: { progress_id: await progressOf("a"), rule_id: { in: [need("rSt"), need("rUsbFile"), need("rLapFile")] } } });
    expect(rows.every((r) => !r.seen)).toBe(true);
  });

  it("when the hidden author is revealed, her statement appears by itself (and she does, with a plain message)", T, async () => {
    await fire("a", "rH", "2026-10-14T20:10:00Z");
    const r = await list("a");
    const byId = Object.fromEntries(r.body.notifications.map((n: any) => [n.id, n]));
    expect(byId[`person:${need("h")}`]).toMatchObject({ message: "A new person was added to People: Rania Saleh", screen: "PEOPLE" });
    expect(byId[`statement:${need("st")}`]).toMatchObject({ message: "A new statement was added to the case file: Second statement", seen: false });
  });

  it("opening the USB on the scene (the real path): its file appears, and the rule of the USB fires for A only", T, async () => {
    const r = await inspect("a", 0.2, 0.2);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.notifications).toEqual(["A lab report on the USB came in"]);
    const ids_ = (await list("a")).body.notifications.map((n: any) => n.id);
    expect(ids_).toContain(`evidence:${need("usbFile")}`);
    expect(ids_).toContain(`report:${need("report")}`);
    expect((await list("b")).body.notifications).toEqual([]);
  });

  it("a locked laptop: its file waits until the right password opens it", T, async () => {
    expect((await inspect("a", 0.7, 0.7)).body).toMatchObject({ device: { locked: true } });
    expect((await list("a")).body.notifications.map((n: any) => n.id)).not.toContain(`evidence:${need("lapFile")}`);
    const unlock = (password: string) => request(app).post(`/api/scenes/${need("scene")}/devices/${need("laptop")}/unlock`).set(auth("a")).send({ password });
    expect((await unlock("wrong")).status).toBe(422);
    expect((await list("a")).body.notifications.map((n: any) => n.id)).not.toContain(`evidence:${need("lapFile")}`);
    expect((await unlock("sesame42")).status).toBe(200);
    expect((await list("a")).body.notifications.map((n: any) => n.id)).toContain(`evidence:${need("lapFile")}`);
  });

  it("the count is over every visible notification; the list stops at the newest 50", T, async () => {
    for (let i = 0; i < 55; i++) await fire("a", `rObs${i}`, `2026-10-15T0${Math.floor(i / 10)}:${String(i % 10).padStart(2, "0")}:00Z`);
    const r = await list("a");
    expect(r.body.notifications).toHaveLength(50);
    const unseen = r.body.unseen_count;
    expect(unseen).toBe(55 + 6);              // 55 observations + glove, person, statement, USB file, report, laptop file
    expect(r.body.notifications[0].unlocked_at >= r.body.notifications[49].unlocked_at).toBe(true);
  });

  it("markSeen marks what was shown (both rules of the glove), and it stays seen", T, async () => {
    const before = (await list("a")).body.unseen_count;
    const m = await seen("a", { ids: [`evidence:${need("glove")}`, `person:${need("h")}`] });
    expect(m.body).toEqual({ marked: 3, unseen_count: before - 2 });              // glove: 2 rows, person: 1 row
    const again = await seen("a", { ids: [`evidence:${need("glove")}`] });
    expect(again.body.marked).toBe(0);
    const r = await list("a");
    const all = r.body.notifications;
    const glove = all.find((n: any) => n.id === `evidence:${need("glove")}`) ?? null;
    if (glove) expect(glove.seen).toBe(true);
    expect(r.body.unseen_count).toBe(before - 2);
    const rows = await prisma.progress_unlocks.findMany({ where: { progress_id: await progressOf("a"), rule_id: { in: [need("rGlove1"), need("rGlove2")] } } });
    expect(rows.map((x) => x.seen)).toEqual([true, true]);
  });
});

describe("the requests themselves", () => {
  it("401 without a token, 403 before opening the case, 404 for a draft or a missing case", T, async () => {
    expect((await request(app).get(base())).status).toBe(401);
    expect((await list("c")).status).toBe(403);
    expect((await seen("c", { ids: [`evidence:${need("glove")}`] })).status).toBe(403);
    expect((await list("a", "draft")).status).toBe(404);
    expect((await request(app).get(`/api/cases/999999999999/notifications`).set(auth("a"))).status).toBe(404);
  });

  it("422 for a bad body: no ids, an id that is not an item, a rule id, 'all', another field", T, async () => {
    for (const body of [{}, { ids: [] }, { ids: ["rule:1"] }, { ids: ["evidence:abc"] }, { ids: ["1"] }, { all: true },
                        { ids: [`evidence:${need("glove")}`], progress_id: "1" }, { ids: Array.from({ length: 101 }, (_, i) => `person:${i}`) }])
      expect((await seen("a", body)).status, JSON.stringify(body).slice(0, 80)).toBe(422);
  });
});
