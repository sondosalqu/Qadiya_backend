import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { withDraftCase } from "../../src/services/draft-guard.service.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Phase B, part one: two admins on the Points and the unlock rules of one draft. A save needs the version the admin
   saw (If-Match); the compare and the write are one transaction under the case lock. A refused save writes nothing.
   Neon test branch only; its own users and TEST-DV-… cases, deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-DV-${RUN}`;
const T = { timeout: 90_000 };
const tok = { one: "", two: "" };
type Who = keyof typeof tok;
interface Ids { case: bigint; clue: bigint; clue2: bigint; e: bigint[] }
const POINTS = { initial_points: 100, cost_start_interview: 5, cost_confront: 2, cost_visual_comparison: 5, cost_advanced_enhance: 3 };

async function makeCase(k: string): Promise<Ids> {
  const id = (await prisma.cases.create({ data: { case_number: `${PREFIX}-${k}`, title: `${PREFIX} ${k}`, case_type: "theft", created_by: users[0] }, select: { case_id: true } })).case_id;
  const e: bigint[] = [];
  for (let i = 1; i <= 4; i++)
    e.push((await prisma.evidence_items.create({ data: { case_id: id, origin_type: "police", media_type: "object", code: `E-0${i}`, title: `Item ${i}`, is_hidden_initially: true }, select: { evidence_id: true } })).evidence_id);
  const clue = async (code: string) => (await prisma.clues.create({ data: { case_id: id, code, title: code }, select: { clue_id: true } })).clue_id;
  return { case: id, clue: await clue("CL-01"), clue2: await clue("CL-02"), e };
}
const users: bigint[] = [];
let a: Ids, b: Ids, pub: Ids;

const url = (c: Ids, path: string) => `/api/admin/cases/${c.case}${path}`;
const call = (method: "put" | "delete" | "post", c: Ids, path: string, version: string | null, body?: object, who: Who = "one") => {
  let r = request(app)[method](url(c, path)).set({ Authorization: `Bearer ${tok[who]}` });
  if (version !== null) r = r.set("If-Match", version);
  return r.send(body).then((x) => x);
};
const read = async (c: Ids, who: Who = "one") => (await request(app).get(url(c, "/game-rules")).set({ Authorization: `Bearer ${tok[who]}` })).body;
const rule = (c: Ids, i: number, over: object = {}) => ({ trigger_type: "clue_found", trigger_clue_id: String(c.clue), target: { kind: "evidence", id: String(c.e[i]) }, ...over });
const addRule = async (c: Ids, i: number) => (await call("post", c, "/unlock-rules", null, rule(c, i))).body.rule as { rule_id: string; version: string };
/** every value these routes can change, and "last saved": a refusal must not move that either */
const stored = async (c: Ids) => JSON.stringify([
  await prisma.cases.findUnique({ where: { case_id: c.case } }), await prisma.unlock_rules.findMany({ where: { case_id: c.case }, orderBy: { rule_id: "asc" } }),
], (_k, v) => (typeof v === "bigint" ? String(v) : v));
const result = (r: { status: number; body: any }) => [r.status, r.body.error?.code];

beforeAll(async () => {
  for (const [i, who] of (["one", "two"] as const).entries()) {
    const name = `dv_${who}_${RUN.toLowerCase()}`;
    users[i] = (await prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() }, select: { user_id: true } })).user_id;
    tok[who] = signToken({ sub: String(users[i]), role: "admin" });
  }
  [a, b, pub] = await Promise.all(["A", "B", "PUB"].map(makeCase));
  await addRule(pub, 0);
  await publishFixtures(pub.case);
}, 180_000);
afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { user_id: { in: users } } });
}, 60_000);

describe("versions", () => {
  it("a read gives the points and every rule their own version, the same for every admin; one part does not move another", T, async () => {
    const r1 = await addRule(a, 0), r2 = await addRule(a, 1);
    const x = await read(a), y = await read(a, "two");
    expect(y).toEqual(x);
    expect(x.points_version).toMatch(/^[0-9a-f]{64}$/);
    expect(x.rules.map((r: any) => r.version)).toEqual([r1.version, r2.version]);
    expect(r1.version).not.toBe(r2.version);

    const saved = await call("put", a, "/points", x.points_version, { ...POINTS, cost_confront: 9 });
    expect([saved.status, Object.keys(saved.body).sort()]).toEqual([200, ["points", "points_version"]]);
    expect((await call("put", a, `/unlock-rules/${r1.rule_id}`, r1.version, rule(a, 0, { notify_message: "one" }))).status).toBe(200);
    const z = await read(a);
    expect(z.points_version).toBe(saved.body.points_version);
    expect(z.points_version).not.toBe(x.points_version);
    expect(z.rules[0].version).not.toBe(r1.version);
    expect(z.rules[1].version).toBe(r2.version);
  });

  it("the version a save returns is the next one to send; saving the same values keeps it", T, async () => {
    const v0 = (await read(a)).points_version;
    const one = await call("put", a, "/points", v0, { ...POINTS, initial_points: 70 });
    const two = await call("put", a, "/points", `"${one.body.points_version}"`, { ...POINTS, initial_points: 71 });
    const same = await call("put", a, "/points", two.body.points_version, { ...POINTS, initial_points: 71 });
    expect([one.status, two.status, same.status]).toEqual([200, 200, 200]);
    expect(same.body.points_version).toBe(two.body.points_version);
  });

  it("the browser may send If-Match (CORS)", async () => {
    const r = await request(app).options(url(a, "/points")).set("Origin", "http://localhost:3000").set("Access-Control-Request-Method", "PUT").set("Access-Control-Request-Headers", "authorization,content-type,if-match");
    expect(String(r.headers["access-control-allow-headers"])).toMatch(/if-match/i);
  });
});

describe("a save without the right version writes nothing", () => {
  it("missing 428, malformed 400, old 409 with what is saved now — points, edit and delete of a rule", T, async () => {
    const r = await addRule(b, 0);
    const old = await read(b);
    await call("put", b, "/points", old.points_version, { ...POINTS, initial_points: 55 }, "two");
    await call("put", b, `/unlock-rules/${r.rule_id}`, r.version, rule(b, 0, { notify_message: "theirs" }), "two");
    const now = await read(b);
    const before = await stored(b);
    const path = `/unlock-rules/${r.rule_id}`;
    for (const [method, p, stale, body, current] of [
      ["put", "/points", old.points_version, POINTS, { points: now.points, points_version: now.points_version }],
      ["put", path, r.version, rule(b, 1), { rule: now.rules[0] }],
      ["delete", path, r.version, undefined, { rule: now.rules[0] }],
    ] as const) {
      expect(result(await call(method, b, p, null, body)), `${method} ${p}`).toEqual([428, "VERSION_REQUIRED"]);
      for (const bad of ["*", `W/"${stale}"`, "abc", `"${stale}", "${now.points_version}"`])
        expect(result(await call(method, b, p, bad, body)), `${method} ${p} ${bad}`).toEqual([400, "INVALID_VERSION"]);
      const no = await call(method, b, p, stale, body);
      expect(result(no), `${method} ${p}`).toEqual([409, "DRAFT_CHANGED"]);
      expect(no.body.current).toEqual(current);
    }
    // the version of another part is no version of this one
    expect(result(await call("put", b, "/points", now.rules[0].version, POINTS))).toEqual([409, "DRAFT_CHANGED"]);
    expect(await stored(b)).toBe(before);
  });

  it("Keep mine: the version sent back with the refusal works once; a third change is refused again", T, async () => {
    const v = (await read(b)).points_version;
    await call("put", b, "/points", v, { ...POINTS, initial_points: 60 }, "two");
    const first = await call("put", b, "/points", v, { ...POINTS, initial_points: 80 });
    await call("put", b, "/points", first.body.current.points_version, { ...POINTS, initial_points: 61 }, "two");
    const again = await call("put", b, "/points", first.body.current.points_version, { ...POINTS, initial_points: 80 });
    expect(result(again)).toEqual([409, "DRAFT_CHANGED"]);
    expect(again.body.current.points.initial_points).toBe(61);
    expect((await call("put", b, "/points", again.body.current.points_version, { ...POINTS, initial_points: 80 })).status).toBe(200);
  });
});

describe("Keep mine is an ordinary save", () => {
  it("with the fresh version the values are checked as always", T, async () => {
    const x = await read(b);
    const r = x.rules[0], path = `/unlock-rules/${r.rule_id}`;
    const before = await stored(b);
    for (const bad of [{ ...POINTS, initial_points: 0 }, { ...POINTS, cost_confront: -1 }, { initial_points: 5 }])
      expect(result(await call("put", b, "/points", x.points_version, bad))).toEqual([422, "VALIDATION_ERROR"]);
    expect(result(await call("put", b, path, r.version, rule(b, 0, { trigger_clue_id: String(a.clue) })))).toEqual([422, "CLUE_NOT_IN_CASE"]);
    expect(result(await call("put", b, path, r.version, rule(b, 0, { notify_message: "Item 4 is next" })))).toEqual([422, "NOTIFY_REVEALS_HIDDEN"]);
    expect(await stored(b)).toBe(before);
  });

  it("published after the conflict: the fresh version of the refusal is no use any more", T, async () => {
    const c = await makeCase("LATE");
    const r = await addRule(c, 0);
    const path = `/unlock-rules/${r.rule_id}`;
    const v = (await read(c)).points_version;
    await call("put", c, "/points", v, { ...POINTS, initial_points: 60 }, "two");
    await call("put", c, path, r.version, rule(c, 0, { notify_message: "theirs" }), "two");
    const points = await call("put", c, "/points", v, POINTS), edit = await call("put", c, path, r.version, rule(c, 1)), del = await call("delete", c, path, r.version);
    expect([points, edit, del].map(result)).toEqual(Array(3).fill([409, "DRAFT_CHANGED"]));
    await publishFixtures(c.case);
    const before = await stored(c);
    expect(result(await call("put", c, "/points", points.body.current.points_version, POINTS))).toEqual([409, "NOT_A_DRAFT"]);
    expect(result(await call("put", c, path, edit.body.current.rule.version, rule(c, 1)))).toEqual([409, "NOT_A_DRAFT"]);
    expect(result(await call("delete", c, path, del.body.current.rule.version))).toEqual([409, "NOT_A_DRAFT"]);
    expect(await stored(c)).toBe(before);
  });
});

describe("two admins at the same moment, with the same version", () => {
  const both = (f: (who: Who) => Promise<{ status: number; body: any }>) => Promise.all([f("one"), f("two")]);
  const oneWins = (rs: { status: number; body: any }[], ok: number) => {
    const won = rs.findIndex((r) => r.status === ok);
    expect(rs.map(result).sort(), JSON.stringify(rs.map((r) => r.body))).toContainEqual([409, "DRAFT_CHANGED"]);
    expect(rs.filter((r) => r.status === ok)).toHaveLength(1);
    return won;
  };

  it("points and a rule: one is saved, the other is refused and shown the saved one", T, async () => {
    for (let i = 0; i < 3; i++) {
      const v = (await read(a)).points_version;
      const rs = await both((who) => call("put", a, "/points", v, { ...POINTS, initial_points: who === "one" ? 200 + i : 300 + i }, who));
      const won = oneWins(rs, 200);
      expect(rs[1 - won].body.current).toEqual(rs[won].body);
      expect((await read(a)).points).toEqual(rs[won].body.points);
    }
    const r = (await read(a)).rules[1];
    const rs = await both((who) => call("put", a, `/unlock-rules/${r.rule_id}`, r.version, rule(a, 1, { notify_message: `from ${who}` }), who));
    const won = oneWins(rs, 200);
    expect((await read(a)).rules[1]).toEqual(rs[won].body.rule);
  });

  it("the second save waits for the lock, then compares with what the first one wrote", T, async () => {
    const v = (await read(a)).points_version;
    let release!: () => void, holding!: () => void;
    const released = new Promise<void>((r) => { release = r; }), held = new Promise<void>((r) => { holding = r; });
    const first = withDraftCase(a.case, async (tx) => {
      await tx.cases.update({ where: { case_id: a.case }, data: { initial_points: 444 } });
      holding();
      await released;
    });
    await held;
    const second = call("put", a, "/points", v, POINTS);
    expect(await Promise.race([second.then(() => "answered"), new Promise((r) => setTimeout(() => r("waiting"), 1_500))])).toBe("waiting");
    release();
    await first;
    const r = await second;
    expect(result(r)).toEqual([409, "DRAFT_CHANGED"]);
    expect(r.body.current.points.initial_points).toBe(444);
  });

  it("an edit and a delete: the rule is either deleted or edited, never both", T, async () => {
    const r = await addRule(a, 2);
    const path = `/unlock-rules/${r.rule_id}`;
    const [put, del] = await Promise.all([call("put", a, path, r.version, rule(a, 2, { notify_message: "edited" })), call("delete", a, path, r.version, undefined, "two")]);
    const left = await prisma.unlock_rules.findUnique({ where: { rule_id: BigInt(r.rule_id) } });
    if (del.status === 204) {
      expect(result(put)).toEqual([404, "RULE_NOT_FOUND"]);
      expect(left).toBeNull();
    } else {
      expect([put.status, result(del)]).toEqual([200, [409, "DRAFT_CHANGED"]]);
      expect(left?.notify_message).toBe("edited");
    }
  });

  it("different parts: both are saved", T, async () => {
    const x = await read(a);
    const [p, r] = await Promise.all([
      call("put", a, "/points", x.points_version, { ...POINTS, initial_points: 90 }),
      call("put", a, `/unlock-rules/${x.rules[0].rule_id}`, x.rules[0].version, rule(a, 0, { notify_message: "both" }), "two"),
    ]);
    expect([p.status, r.status]).toEqual([200, 200]);
    const y = await read(a);
    expect([y.points.initial_points, y.rules[0].notify_message]).toEqual([90, "both"]);
  });

  it("the same new rule from both: one is added, the other is RULE_EXISTS", T, async () => {
    const n = (await read(a)).rules.length;
    const rs = await both((who) => call("post", a, "/unlock-rules", null, rule(a, 3), who));
    expect(rs.map(result).sort()).toEqual([[201, undefined], [409, "RULE_EXISTS"]]);
    expect((await read(a)).rules).toHaveLength(n + 1);
  });
});

describe("a rule another admin deleted while it is edited", () => {
  it("saving or deleting it is 404 and does not bring it back; adding it as a new rule works", T, async () => {
    const r = await addRule(b, 2);
    const path = `/unlock-rules/${r.rule_id}`;
    expect((await call("delete", b, path, r.version, undefined, "two")).status).toBe(204);
    const before = await stored(b);
    expect(result(await call("put", b, path, r.version, rule(b, 2, { notify_message: "mine" })))).toEqual([404, "RULE_NOT_FOUND"]);
    expect(result(await call("delete", b, path, r.version))).toEqual([404, "RULE_NOT_FOUND"]);
    expect(await stored(b)).toBe(before);
    const made = await call("post", b, "/unlock-rules", null, rule(b, 2, { notify_message: "mine" }));
    expect([made.status, made.body.rule?.notify_message]).toEqual([201, "mine"]);
  });
});

describe("a published case", () => {
  it("does not change with the right version, an old one or none: NOT_A_DRAFT", T, async () => {
    const x = await read(pub);
    const before = await stored(pub);
    for (const v of [x.points_version, "0".repeat(64), null])
      expect(result(await call("put", pub, "/points", v, POINTS))).toEqual([409, "NOT_A_DRAFT"]);
    for (const v of [x.rules[0].version, null]) {
      expect(result(await call("put", pub, `/unlock-rules/${x.rules[0].rule_id}`, v, rule(pub, 1)))).toEqual([409, "NOT_A_DRAFT"]);
      expect(result(await call("delete", pub, `/unlock-rules/${x.rules[0].rule_id}`, v))).toEqual([409, "NOT_A_DRAFT"]);
    }
    expect(result(await call("post", pub, "/unlock-rules", null, rule(pub, 1)))).toEqual([409, "NOT_A_DRAFT"]);
    expect(await stored(pub)).toBe(before);
  });
});
