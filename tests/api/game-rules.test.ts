import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { makeCaseReachable, publishFixtures, purgeTestCases } from "./fixtures.js";

/* Step 3.4 — Game Rules (admin): Investigation Points and unlock rules.
   Changes only on a draft (withDraftCase + v4.9), every id of a rule from the same case, confront
   rules with their person, messages that do not name what is still hidden, and nothing of the
   rules ever reaches a player. Runs on the Neon test branch; removes its cases at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };
const NUM = (k: string) => `TEST-GR-${k}-${RUN}`;
const SECRET = `SECRET-MSG-${RUN}`;

type Ids = Record<string, bigint>;
const users: Ids = {};
const tok: Record<string, string> = {};
const c: Record<string, Ids> = { draft: {}, other: {}, pub: {} };
const need = (o: Ids, k: string) => {
  const v = o[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);
  return v;
};
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const base = (k: string) => `/api/admin/cases/${need(c[k], "case")}`;
/** the version an admin has after opening the case now (draft-version.test.ts covers the conflicts) */
const versions = async (k: string) => (await request(app).get(`${base(k)}/game-rules`).set(auth("admin"))).body;
const pointsVersion = async (k: string): Promise<string> => (await versions(k)).points_version;
const ruleVersion = async (k: string, id: string): Promise<string> => (await versions(k)).rules.find((r: any) => r.rule_id === id)?.version ?? "0".repeat(64);
const rulesOf = (k: string) => prisma.unlock_rules.count({ where: { case_id: need(c[k], "case") } });

async function fill(k: string) {
  const o = c[k];
  o.case = (await prisma.cases.create({ data: { case_number: NUM(k), title: `Rules ${k}`, case_type: "theft", created_by: need(users, "admin") }, select: { case_id: true } })).case_id;
  const id = o.case;
  const person = async (key: string, code: string, name: string, extra: object = {}) => {
    o[key] = (await prisma.persons.create({ data: { case_id: id, code, full_name: name, person_role: "suspect", ...extra }, select: { person_id: true } })).person_id;
  };
  await person("p", "P-01", "Omar Khatib");                                            // visible, can be interviewed
  await person("q", "P-02", "Rania Saleh", { is_hidden_initially: true });             // hidden
  await person("r", "P-03", "Silent Neighbour", { is_interrogable: false });           // visible, cannot be interviewed
  await person("h2", "P-04", "Ziad Haddad", { is_hidden_initially: true, is_interrogable: true });
  const ev = async (key: string, code: string, title: string, hidden: boolean) => {
    o[key] = (await prisma.evidence_items.create({ data: { case_id: id, origin_type: "police", media_type: "object", code, title, is_hidden_initially: hidden }, select: { evidence_id: true } })).evidence_id;
  };
  await ev("e1", "E-01", "Kitchen knife", false);
  await ev("e2", "E-02", "Bloody glove", true);
  o.st = (await prisma.statements.create({ data: { case_id: id, person_id: o.p, statement_type: "other", title: "Second statement", statement_text: "x", is_hidden_initially: true }, select: { statement_id: true } })).statement_id;
  o.rep = (await prisma.police_reports.create({ data: { case_id: id, report_type: "lab", title: "Lab report", content: "x", is_hidden_initially: true }, select: { report_id: true } })).report_id;
  o.obs = (await prisma.police_observations.create({ data: { case_id: id, description: "Mud on the stairs", is_hidden_initially: true }, select: { observation_id: true } })).observation_id;
  o.post = (await prisma.social_posts.create({ data: { case_id: id, person_id: o.p, code: "POST-01", caption: "x", is_hidden_initially: true }, select: { post_id: true } })).post_id;
  o.scene = (await prisma.crime_scenes.create({ data: { case_id: id, code: "garage", title: "Garage", is_hidden_initially: true }, select: { scene_id: true } })).scene_id;
  o.conn = (await prisma.person_connections.create({ data: { case_id: id, person_a_id: o.p, person_b_id: o.q, relation_label: "cousins", is_hidden_initially: true }, select: { connection_id: true } })).connection_id;
  o.clue = (await prisma.clues.create({ data: { case_id: id, code: "CL-01", title: "Knife", evidence_id: o.e1 }, select: { clue_id: true } })).clue_id;
}

const rule = (k: string, over: Record<string, unknown> = {}) => ({
  trigger_type: "clue_found", trigger_clue_id: String(need(c[k], "clue")), target: { kind: "evidence", id: String(need(c[k], "e2")) }, ...over,
});

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `gr_${RUN.toLowerCase()}_${k}`;
    users[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(users[k]), role });
  }
  for (const k of ["draft", "other", "pub"]) await fill(k);
  // the published case has one rule (with a message), then it is published and a player opens it
  c.pub.rule = (await prisma.unlock_rules.create({
    data: { case_id: c.pub.case, trigger_type: "clue_found", trigger_clue_id: c.pub.clue, unlock_evidence_id: c.pub.e2, notify_message: SECRET },
    select: { rule_id: true },
  })).rule_id;
  await publishFixtures(need(c.pub, "case"));
  expect((await request(app).post(`/api/cases/${c.pub.case}/open`).set(auth("player"))).status).toBe(200);
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-GR-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `gr_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("who may use it", () => {
  it("a player gets 403 and no token 401 on every Game Rules route; a missing case is 404", T, async () => {
    const calls = (h: Record<string, string>) => [
      request(app).get(`${base("draft")}/game-rules`).set(h),
      request(app).put(`${base("draft")}/points`).set(h).send({ initial_points: 1, cost_start_interview: 0, cost_confront: 0, cost_visual_comparison: 0, cost_advanced_enhance: 0 }),
      request(app).post(`${base("draft")}/unlock-rules`).set(h).send(rule("draft")),
      request(app).put(`${base("pub")}/unlock-rules/${c.pub.rule}`).set(h).send(rule("pub")),
      request(app).delete(`${base("pub")}/unlock-rules/${c.pub.rule}`).set(h),
    ];
    for (const r of await Promise.all(calls(auth("player")))) expect(r.status).toBe(403);
    for (const r of await Promise.all(calls({}))) expect(r.status).toBe(401);
    expect(await rulesOf("draft")).toBe(0);
    expect(await rulesOf("pub")).toBe(1);
    expect((await request(app).get(`/api/admin/cases/999999999999/game-rules`).set(auth("admin"))).status).toBe(404);
  });

  it("a player never sees a rule or its message on any of his routes", T, async () => {
    const id = need(c.pub, "case");
    for (const p of ["file", "people", "statements", "social", "evidence", "points", "notes", "timeline", "board"]) {
      const r = await request(app).get(`/api/cases/${id}/${p}`).set(auth("player"));
      expect(r.status, p).toBe(200);
      const body = JSON.stringify(r.body);
      expect(body, p).not.toContain(SECRET);
      expect(body, p).not.toMatch(/unlock_rule|trigger_clue|notify_message|rule_id/);
    }
  });
});

describe("read", () => {
  it("shows the points, the rules with their labels, the hidden items a rule can reveal, and what nothing reveals yet", T, async () => {
    const r = await request(app).get(`${base("pub")}/game-rules`).set(auth("admin"));
    expect(r.status).toBe(200);
    expect(r.body.case).toMatchObject({ publish_status: "published", editable: false });
    expect(r.body.points).toEqual({ initial_points: 100, cost_start_interview: 5, cost_confront: 2, cost_visual_comparison: 5, cost_advanced_enhance: 3 });
    expect(r.body.rules).toEqual([expect.objectContaining({
      rule_id: String(c.pub.rule), trigger_type: "clue_found", trigger_person: null, notify_message: SECRET,
      trigger_clue: { clue_id: String(c.pub.clue), code: "CL-01", title: "Knife" },
      target: { kind: "evidence", id: String(c.pub.e2), code: "E-02", label: "Bloody glove", hidden: true },
    })]);
    const targets = r.body.options.targets as { kind: string; hidden: boolean }[];
    expect(targets.every((t) => t.hidden)).toBe(true);                     // only Part B can be revealed
    expect(new Set(targets.map((t) => t.kind))).toEqual(new Set(["person", "evidence", "statement", "report", "observation", "post", "scene", "connection"]));
    expect(r.body.unrevealed.some((t: any) => t.kind === "evidence" && t.id === String(c.pub.e2))).toBe(false);
    expect(r.body.unrevealed.some((t: any) => t.kind === "person" && t.id === String(c.pub.q))).toBe(true);
    expect(r.body.options.persons.find((p: any) => p.person_id === String(c.pub.r))).toMatchObject({ interrogable: false });
  });
});

describe("Investigation Points", () => {
  const good = { initial_points: 60, cost_start_interview: 4, cost_confront: 1, cost_visual_comparison: 6, cost_advanced_enhance: 0 };

  it("a draft's points change; the values are checked (all of them, whole numbers, in range, nothing else)", T, async () => {
    const r = await request(app).put(`${base("draft")}/points`).set(auth("admin")).set("If-Match", await pointsVersion("draft")).send(good);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.points).toEqual(good);
    expect(await prisma.cases.findUniqueOrThrow({ where: { case_id: c.draft.case }, select: { initial_points: true, cost_start_interview: true, cost_confront: true, cost_visual_comparison: true, cost_advanced_enhance: true } })).toEqual(good);
    const version = await pointsVersion("draft");
    for (const bad of [
      { ...good, initial_points: 0 }, { ...good, cost_confront: -1 }, { ...good, cost_start_interview: 2.5 },
      { ...good, initial_points: "60" }, { ...good, cost_advanced_enhance: 5000 },
      (({ cost_confront: _x, ...rest }) => rest)(good), { ...good, publish_status: "published" }, { ...good, case_id: "1" },
    ]) expect((await request(app).put(`${base("draft")}/points`).set(auth("admin")).set("If-Match", version).send(bad)).status, JSON.stringify(bad)).toBe(422);
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: c.draft.case } })).initial_points).toBe(60);
  });

  it("a published case's points do not change (409)", T, async () => {
    const r = await request(app).put(`${base("pub")}/points`).set(auth("admin")).send(good);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("NOT_A_DRAFT");
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: c.pub.case } })).initial_points).toBe(100);
  });
});

describe("unlock rules on a draft", () => {
  const post = (body: object, k = "draft") => request(app).post(`${base(k)}/unlock-rules`).set(auth("admin")).send(body);

  it("clue_found reveals any kind of hidden item", T, async () => {
    const o = c.draft;
    for (const [kind, key] of [["person", "q"], ["evidence", "e2"], ["statement", "st"], ["report", "rep"], ["observation", "obs"],
                               ["post", "post"], ["scene", "scene"], ["connection", "conn"]] as const) {
      const r = await post(rule("draft", { target: { kind, id: String(need(o, key)) } }));
      expect(r.status, `${kind}: ${JSON.stringify(r.body)}`).toBe(201);
      expect(r.body.rule.target).toMatchObject({ kind, id: String(need(o, key)), hidden: true });
    }
    expect(await rulesOf("draft")).toBe(8);
    const g = await request(app).get(`${base("draft")}/game-rules`).set(auth("admin"));
    expect(g.body.case.editable).toBe(true);
    expect(g.body.unrevealed.map((t: any) => t.kind)).toEqual(["person"]);   // only Ziad (h2) is left
  });

  it("confront needs a person of this case who can be interviewed (and not the one it reveals)", T, async () => {
    const o = c.draft;
    const confront = (over: object) => rule("draft", { trigger_type: "confront", target: { kind: "person", id: String(o.h2) }, ...over });
    const ok = await post(confront({ trigger_person_id: String(o.p) }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.rule).toMatchObject({ trigger_type: "confront", trigger_person: { person_id: String(o.p), full_name: "Omar Khatib" } });

    const no = async (body: object, status: number, code: string) => {
      const r = await post(body);
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      expect(r.body.error.code, JSON.stringify(r.body)).toBe(code);
    };
    await no(confront({}), 422, "VALIDATION_ERROR");                                         // no person
    await no(confront({ trigger_person_id: String(o.r) }), 422, "PERSON_NOT_INTERROGABLE");
    await no(confront({ trigger_person_id: String(c.other.p) }), 422, "PERSON_NOT_IN_CASE");
    await no(confront({ trigger_person_id: String(o.h2) }), 422, "RULE_CIRCULAR");
    await no(rule("draft", { trigger_person_id: String(o.p) }), 422, "VALIDATION_ERROR");    // clue_found has no person
    await no(confront({ trigger_person_id: String(o.p) }), 409, "RULE_EXISTS");              // the same rule twice
  });

  it("every id must be of this case; the target must be hidden; the body is checked", T, async () => {
    const before = await rulesOf("draft");
    const no = async (body: object, code: string) => {
      const r = await post(body);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.code, JSON.stringify(r.body)).toBe(code);
    };
    await no(rule("draft", { trigger_clue_id: String(c.other.clue) }), "CLUE_NOT_IN_CASE");
    await no(rule("draft", { target: { kind: "evidence", id: String(c.other.e2) } }), "TARGET_NOT_IN_CASE");
    await no(rule("draft", { target: { kind: "person", id: String(c.other.q) } }), "TARGET_NOT_IN_CASE");
    await no(rule("draft", { target: { kind: "scene", id: String(c.draft.e2) } }), "TARGET_NOT_IN_CASE");   // an id of another kind
    await no(rule("draft", { target: { kind: "evidence", id: String(c.draft.e1) } }), "TARGET_NOT_HIDDEN");
    await no(rule("draft", { target: { kind: "person", id: String(c.draft.p) } }), "TARGET_NOT_HIDDEN");
    for (const bad of [
      rule("draft", { trigger_type: "visit" }), rule("draft", { target: { kind: "clue", id: "1" } }), rule("draft", { trigger_clue_id: "abc" }),
      rule("draft", { case_id: String(c.other.case) }), rule("draft", { notify_message: "x".repeat(256) }), {},
    ]) await no(bad, "VALIDATION_ERROR");
    expect(await rulesOf("draft")).toBe(before);
    expect(await rulesOf("other")).toBe(0);
  });

  it("a message may name what the rule reveals, never another hidden item", T, async () => {
    const o = c.draft;
    const to = (msg: string, target = { kind: "person", id: String(o.h2) }) =>
      post(rule("draft", { trigger_clue_id: String(o.clue), target, notify_message: msg }));
    for (const leak of ["Rania was there", "rania saleh lied", "Check E-02 now", "The bloody glove is back", "See the Lab report", "Saleh knows more"]) {
      const r = await to(leak);
      expect(r.status, leak).toBe(422);
      expect(r.body.error.code, leak).toBe("NOTIFY_REVEALS_HIDDEN");
      expect(r.body.leaks.length, leak).toBeGreaterThan(0);
    }
    // its own target, visible people and plain words are fine (it is shown when the target is revealed)
    const ok = await to("Ziad Haddad was seen near Omar Khatib");
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const blank = await post(rule("draft", { trigger_type: "confront", trigger_person_id: String(o.p), notify_message: "   " }));
    expect(blank.status, JSON.stringify(blank.body)).toBe(201);
    expect(blank.body.rule.notify_message).toBeNull();                       // blank → no message
  });

  it("edits and deletes a rule of this case only", T, async () => {
    const created = await post(rule("other"), "other");
    expect(created.status).toBe(201);
    const id = created.body.rule.rule_id;
    const put = await request(app).put(`${base("other")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id))
      .send(rule("other", { target: { kind: "report", id: String(c.other.rep) }, notify_message: "A new report was filed" }));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.rule).toMatchObject({ target: { kind: "report", id: String(c.other.rep) }, notify_message: "A new report was filed" });
    const row = await prisma.unlock_rules.findUniqueOrThrow({ where: { rule_id: BigInt(id) } });
    expect([row.unlock_report_id, row.unlock_evidence_id]).toEqual([c.other.rep, null]);   // the old target is cleared

    // through another case's URL it does not exist
    expect((await request(app).put(`${base("draft")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id)).send(rule("draft"))).status).toBe(404);
    expect((await request(app).delete(`${base("draft")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id))).status).toBe(404);
    // an edit that breaks the rules is refused, the rule stays as it was
    expect((await request(app).put(`${base("other")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id)).send(rule("other", { trigger_clue_id: String(c.draft.clue) }))).status).toBe(422);
    expect((await prisma.unlock_rules.findUniqueOrThrow({ where: { rule_id: BigInt(id) } })).trigger_clue_id).toBe(c.other.clue);

    expect((await request(app).delete(`${base("other")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id))).status).toBe(204);
    expect((await request(app).delete(`${base("other")}/unlock-rules/${id}`).set(auth("admin")).set("If-Match", await ruleVersion("other", id))).status).toBe(404);
    expect(await rulesOf("other")).toBe(0);
  });
});

describe("a published case's rules do not change", () => {
  it("create, edit and delete are 409 and nothing changes", T, async () => {
    const id = c.pub.rule;
    for (const r of [
      await request(app).post(`${base("pub")}/unlock-rules`).set(auth("admin")).send(rule("pub", { target: { kind: "person", id: String(c.pub.q) } })),
      await request(app).put(`${base("pub")}/unlock-rules/${id}`).set(auth("admin")).send(rule("pub", { notify_message: "changed" })),
      await request(app).delete(`${base("pub")}/unlock-rules/${id}`).set(auth("admin")),
    ]) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("NOT_A_DRAFT");
    }
    expect(await rulesOf("pub")).toBe(1);
    expect((await prisma.unlock_rules.findUniqueOrThrow({ where: { rule_id: id } })).notify_message).toBe(SECRET);
  });

  it("no side way either: Prisma or SQL straight to the table is refused by the database", T, async () => {
    await expect(prisma.unlock_rules.update({ where: { rule_id: c.pub.rule }, data: { notify_message: "x" } })).rejects.toThrow(/QD_NOT_A_DRAFT/);
    await expect(prisma.unlock_rules.delete({ where: { rule_id: c.pub.rule } })).rejects.toThrow(/QD_NOT_A_DRAFT/);
    await expect(prisma.unlock_rules.create({ data: { case_id: c.pub.case, trigger_type: "clue_found", trigger_clue_id: c.pub.clue, unlock_person_id: c.pub.q } })).rejects.toThrow(/QD_NOT_A_DRAFT/);
    await expect(prisma.cases.update({ where: { case_id: c.pub.case }, data: { cost_confront: 0 } })).rejects.toThrow(/QD_NOT_A_DRAFT/);
    expect(await rulesOf("pub")).toBe(1);
  });

  it("a rule and a publish at the same moment: either the rule is in the published case, or it is refused", T, async () => {
    // a fresh draft: publish needs nothing of the media here, so it may win or lose the race
    const k = "race";
    c[k] = {};
    await fill(k);
    await prisma.crime_scenes.updateMany({ where: { case_id: c[k].case }, data: { image_url: "/media/gr.jpg" } });
    await prisma.case_solutions.create({ data: { case_id: c[k].case, solution_narrative: "x" } });
    await prisma.solution_culprits.create({ data: { case_id: c[k].case, person_id: c[k].p } });
    await prisma.solution_timeline.create({ data: { case_id: c[k].case, seq: 1, title: "x", match_clue_id: c[k].clue } });
    await prisma.solution_clues.create({ data: { case_id: c[k].case, clue_id: c[k].clue, importance: "critical" } });
    await makeCaseReachable(c[k].case);                                    // 3.5: every Part B item reachable
    const before = await rulesOf(k);
    const [made, pub] = await Promise.all([
      request(app).post(`${base(k)}/unlock-rules`).set(auth("admin")).send(rule(k)),
      request(app).post(`${base(k)}/publish`).set(auth("admin")),
    ]);
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect([201, 409]).toContain(made.status);
    expect(await rulesOf(k)).toBe(before + (made.status === 201 ? 1 : 0));
  });
});
