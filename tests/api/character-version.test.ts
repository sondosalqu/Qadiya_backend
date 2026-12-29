import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { withDraftCase } from "../../src/services/draft-guard.service.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";

/* Phase B, part two: two admins on one character. The sheet (personality, way of speaking, facts) and the look (voice,
   3D) have their own versions. The list of facts is saved whole, so an old list must never delete a fact another admin
   added. The merge itself is the page's (Qadiya_web/tests/fact-merge.test.mjs); here is what the server accepts.
   Neon test branch only; its own users and TEST-CV-… cases, deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-CV-${RUN}`;
const SECRET = `SECRET-${RUN}`;
const T = { timeout: 90_000 };
const tok = { one: "", two: "", player: "" };
type Who = keyof typeof tok;
interface Ids { case: bigint; person: bigint; other: bigint; clue: bigint }
interface Fact { knowledge_id: string | null; fact_text: string; disclosure: string; is_truthful: boolean; reveal_clue_id: string | null }
const users: bigint[] = [];
let n = 0;

async function makeCase(facts: string[] = ["at home", "saw the car"]): Promise<Ids> {
  const id = (await prisma.cases.create({ data: { case_number: `${PREFIX}-${++n}`, title: `${PREFIX} ${n}`, case_type: "theft", created_by: users[0] }, select: { case_id: true } })).case_id;
  const person = async (name: string, extra: object = {}) =>
    (await prisma.persons.create({ data: { case_id: id, full_name: name, person_role: "suspect", ...extra } as never, select: { person_id: true } })).person_id;
  const p = await person("Omar Khatib", { personality_prompt: `${SECRET} calm`, speaking_style: `${SECRET} short`, voice_name: "Kore", appearance: { glasses: true } });
  for (const t of facts) await prisma.character_knowledge.create({ data: { person_id: p, fact_text: `${SECRET} ${t}`, disclosure: "free" } });
  return { case: id, person: p, other: await person("Rania Saleh"), clue: (await prisma.clues.create({ data: { case_id: id, code: "CL-01", title: "Knife" }, select: { clue_id: true } })).clue_id };
}
const read = async (c: Ids, who: Who = "one", person = c.person) =>
  (await request(app).get(`/api/admin/cases/${c.case}/knowledge`).set({ Authorization: `Bearer ${tok[who]}` })).body.persons?.find((p: any) => p.person_id === String(person));
const put = (c: Ids, version: string | null, body: object, who: Who = "one", person = c.person) => {
  let r = request(app).put(`/api/admin/persons/${person}/knowledge`).set({ Authorization: `Bearer ${tok[who]}` });
  if (version !== null) r = r.set("If-Match", version);
  return r.send(body).then((x) => x);
};
const input = (f: any): Fact => ({ knowledge_id: f.knowledge_id, fact_text: f.fact_text, disclosure: f.disclosure, is_truthful: f.is_truthful, reveal_clue_id: f.reveal_clue?.clue_id ?? null });
const fresh = (t: string): Fact => ({ knowledge_id: null, fact_text: `${SECRET} ${t}`, disclosure: "free", is_truthful: true, reveal_clue_id: null });
const list = (p: any): Fact[] => p.facts.map(input);
const texts = async (c: Ids) => (await prisma.character_knowledge.findMany({ where: { person_id: c.person }, orderBy: { knowledge_id: "asc" } })).map((f) => f.fact_text.replace(`${SECRET} `, ""));
/** everything a save could change, and "last saved" of the case */
const stored = async (c: Ids) => JSON.stringify([
  await prisma.cases.findUnique({ where: { case_id: c.case } }),
  await prisma.persons.findMany({ where: { case_id: c.case }, orderBy: { person_id: "asc" }, include: { character_knowledge: { orderBy: { knowledge_id: "asc" } } } }),
], (_k, v) => (typeof v === "bigint" ? String(v) : v));
const result = (r: { status: number; body: any }) => [r.status, r.body.error?.code];
/** what "current" has: the parts of the person as the page reads them */
const parts = ({ person_id, personality_prompt, speaking_style, facts, voice_name, appearance, warnings, sheet_version, look_version }: any) =>
  ({ person_id, personality_prompt, speaking_style, facts, voice_name, appearance, warnings, sheet_version, look_version });

beforeAll(async () => {
  for (const [i, who] of (["one", "two", "player"] as const).entries()) {
    const name = `cv_${who}_${RUN.toLowerCase()}`, role = who === "player" ? "investigator" : "admin";
    users[i] = (await prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() }, select: { user_id: true } })).user_id;
    tok[who] = signToken({ sub: String(users[i]), role });
  }
}, 60_000);
afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { user_id: { in: users } } });
}, 60_000);

describe("versions", () => {
  it("the sheet and the look have their own, the same for every admin; saving one leaves the other and other people alone", T, async () => {
    const c = await makeCase();
    const x = await read(c), rania = await read(c, "one", c.other);
    expect(await read(c, "two")).toEqual(x);
    for (const v of [x.sheet_version, x.look_version]) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([x.sheet_version, x.look_version, rania.sheet_version, rania.look_version]).size).toBe(4);

    const look = await put(c, x.look_version, { voice_name: "Puck", appearance: { hair_style: "short" } });
    expect(look.status, JSON.stringify(look.body)).toBe(200);
    expect(look.body.sheet_version).toBe(x.sheet_version);
    expect(look.body.look_version).not.toBe(x.look_version);
    const sheet = await put(c, x.sheet_version, { facts: [...list(x), fresh("new")] }, "two");       // opened before the look was saved
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.look_version).toBe(look.body.look_version);
    const now = await read(c);
    expect(parts(now)).toEqual(sheet.body);
    expect([now.voice_name, now.facts.length]).toEqual(["Puck", 3]);
    expect(await read(c, "one", c.other)).toEqual(rania);
  });

  it("the look's version is of what is stored, also of what the page does not show", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    await prisma.$executeRaw`UPDATE persons SET appearance = '{"glasses":true,"tattoo":"yes"}'::jsonb WHERE person_id = ${c.person}`;
    const y = await read(c);
    expect(y.appearance).toEqual(x.appearance);
    expect(y.look_version).not.toBe(x.look_version);
    await prisma.$executeRaw`UPDATE persons SET appearance = '{"tattoo":"yes","glasses":true}'::jsonb WHERE person_id = ${c.person}`;
    expect((await read(c)).look_version).toBe(y.look_version);
  });

  it("one request saves one part", T, async () => {
    const c = await makeCase();
    const x = await read(c), before = await stored(c);
    for (const v of [x.sheet_version, x.look_version])
      expect(result(await put(c, v, { facts: [], voice_name: "Puck" }))).toEqual([422, "VALIDATION_ERROR"]);
    expect(await stored(c)).toBe(before);
  });
});

describe("a save without the right version writes nothing", () => {
  it("missing 428, malformed 400, old or of the other part 409 with what is saved now", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    await put(c, x.sheet_version, { speaking_style: "theirs" }, "two");
    await put(c, x.look_version, { voice_name: "Puck" }, "two");
    const now = await read(c), before = await stored(c);
    for (const [stale, other, body] of [
      [x.sheet_version, now.look_version, { personality_prompt: "mine", speaking_style: null, facts: [] }],
      [x.look_version, now.sheet_version, { voice_name: null, appearance: null }],
    ] as const) {
      expect(result(await put(c, null, body))).toEqual([428, "VERSION_REQUIRED"]);
      for (const bad of ["*", `W/"${stale}"`, "abc"]) expect(result(await put(c, bad, body)), bad).toEqual([400, "INVALID_VERSION"]);
      for (const v of [stale, other]) {
        const r = await put(c, v, body);
        expect(result(r)).toEqual([409, "DRAFT_CHANGED"]);
        expect(r.body.current).toEqual(parts(now));
      }
    }
    expect(await stored(c)).toBe(before);
  });

  it("Keep mine is an ordinary save: the fresh version, the usual checks", T, async () => {
    const c = await makeCase(), d = await makeCase();
    const x = await read(c), before = await stored(c);
    for (const [fact, code] of [
      [{ ...fresh("x"), fact_text: " " }, "VALIDATION_ERROR"], [{ ...fresh("x"), disclosure: "on_confront" }, "VALIDATION_ERROR"],
      [{ ...fresh("x"), disclosure: "on_confront", reveal_clue_id: String(d.clue) }, "CLUE_NOT_IN_CASE"],
      [{ ...fresh("x"), knowledge_id: (await read(d)).facts[0].knowledge_id }, "KNOWLEDGE_NOT_OF_PERSON"],
    ] as const) expect(result(await put(c, x.sheet_version, { facts: [fact] }))).toEqual([422, code]);
    expect(await stored(c)).toBe(before);
  });
});

describe("the facts of two admins", () => {
  it("one adds a fact while the other saves an old list: refused; with the fresh list both facts are there", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    expect((await put(c, x.sheet_version, { facts: [...list(x), fresh("from two")] }, "two")).status).toBe(200);
    const no = await put(c, x.sheet_version, { facts: [...list(x), fresh("from one")] });
    expect(result(no)).toEqual([409, "DRAFT_CHANGED"]);
    expect(await texts(c)).toEqual(["at home", "saw the car", "from two"]);
    const merged = await put(c, no.body.current.sheet_version, { facts: [...list(no.body.current), fresh("from one")] });
    expect(merged.status).toBe(200);
    expect(await texts(c)).toEqual(["at home", "saw the car", "from two", "from one"]);
  });

  it("both change the same fact, one deletes what the other changed: the second is refused and nothing is lost", T, async () => {
    const c = await makeCase();
    const x = await read(c), [a, b] = list(x);
    const edited = { ...a, fact_text: `${SECRET} at work` };
    expect((await put(c, x.sheet_version, { facts: [edited, b] }, "two")).status).toBe(200);
    expect(result(await put(c, x.sheet_version, { facts: [{ ...a, fact_text: "at the bar" }, b] }))).toEqual([409, "DRAFT_CHANGED"]);   // edit / edit
    expect(result(await put(c, x.sheet_version, { facts: [b] }))).toEqual([409, "DRAFT_CHANGED"]);                                   // delete / edit
    expect(await texts(c)).toEqual(["at work", "saw the car"]);

    const y = await read(c);
    expect((await put(c, y.sheet_version, { facts: [b] }, "two")).status).toBe(200);
    const no = await put(c, y.sheet_version, { facts: [{ ...edited, disclosure: "never" }, b] });                                    // edit / delete
    expect(result(no)).toEqual([409, "DRAFT_CHANGED"]);
    // keeping the edited fact after all: its id is gone, so it is a new fact
    expect(result(await put(c, no.body.current.sheet_version, { facts: [b, edited] }))).toEqual([422, "KNOWLEDGE_NOT_OF_PERSON"]);
    expect((await put(c, no.body.current.sheet_version, { facts: [b, { ...edited, knowledge_id: null }] })).status).toBe(200);
    expect(await texts(c)).toEqual(["saw the car", "at work"]);
  });

  it("the same text from both is two facts: the server never joins them by their text", T, async () => {
    const c = await makeCase(["at home"]);
    const x = await read(c);
    await put(c, x.sheet_version, { facts: [...list(x), fresh("he owed him money")] }, "two");
    const now = await read(c);
    const r = await put(c, now.sheet_version, { facts: [...list(now), fresh("he owed him money")] });
    expect(r.status).toBe(200);
    expect(new Set(r.body.facts.map((f: any) => f.knowledge_id)).size).toBe(3);
  });
});

describe("at the same moment, with the same version", () => {
  it("one save of the sheet and one of the look win; every other one is refused, and no list is mixed", T, async () => {
    const c = await makeCase();
    for (let i = 0; i < 2; i++) {
      const x = await read(c);
      const rs = await Promise.all((["one", "two"] as const).map((who) => put(c, x.sheet_version, { facts: [...list(x), fresh(`${who} ${i}`)] }, who)));
      expect(rs.map(result).sort()).toEqual([[200, undefined], [409, "DRAFT_CHANGED"]]);
      const won = rs.find((r) => r.status === 200)!, lost = rs.find((r) => r.status === 409)!;
      expect(lost.body.current).toEqual(won.body);
      expect((await read(c)).facts).toEqual(won.body.facts);
    }
    const x = await read(c);
    const looks = await Promise.all(["Puck", "Leda"].map((voice_name) => put(c, x.look_version, { voice_name })));
    expect(looks.map(result).sort()).toEqual([[200, undefined], [409, "DRAFT_CHANGED"]]);
  });

  it("the sheet and the look at once: both are saved", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    const rs = await Promise.all([put(c, x.sheet_version, { facts: [...list(x), fresh("kept")] }), put(c, x.look_version, { voice_name: "Leda" }, "two")]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    const now = await read(c);
    expect([now.voice_name, now.facts.length]).toEqual(["Leda", 3]);
  });

  it("the second save waits for the lock, then sees the fact the first one added", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    let release!: () => void, holding!: () => void;
    const released = new Promise<void>((r) => { release = r; }), held = new Promise<void>((r) => { holding = r; });
    const first = withDraftCase(c.case, async (tx) => {
      await tx.character_knowledge.create({ data: { person_id: c.person, fact_text: `${SECRET} in between`, disclosure: "never" } });
      holding();
      await released;
    });
    await held;
    const second = put(c, x.sheet_version, { facts: [] });
    expect(await Promise.race([second.then(() => "answered"), new Promise((r) => setTimeout(() => r("waiting"), 1_500))])).toBe("waiting");
    release();
    await first;
    const r = await second;
    expect(result(r)).toEqual([409, "DRAFT_CHANGED"]);
    expect(r.body.current.facts).toHaveLength(3);
    expect(await texts(c)).toEqual(["at home", "saw the car", "in between"]);
  });
});

describe("a published case, and players", () => {
  it("published after the conflict: no version saves any more", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    await put(c, x.sheet_version, { speaking_style: "theirs" }, "two");
    const no = await put(c, x.sheet_version, { facts: [] });
    expect(result(no)).toEqual([409, "DRAFT_CHANGED"]);
    await publishFixtures(c.case);
    const before = await stored(c);
    for (const v of [no.body.current.sheet_version, x.sheet_version, null]) {
      const r = await put(c, v, { facts: [] });
      expect(result(r)).toEqual([409, "NOT_A_DRAFT"]);
      expect(r.body.current).toBeUndefined();
    }
    expect(result(await put(c, x.look_version, { voice_name: null }))).toEqual([409, "NOT_A_DRAFT"]);
    expect(await stored(c)).toBe(before);
  });

  it("a player gets no fact and no version: not from a refusal, not from any of his routes", T, async () => {
    const c = await makeCase();
    const x = await read(c);
    for (const v of [null, "0".repeat(64), x.sheet_version]) {
      const r = await put(c, v, { facts: [] }, "player");
      expect([r.status, Object.keys(r.body)]).toEqual([403, ["error"]]);
      const visitor = await request(app).put(`/api/admin/persons/${c.person}/knowledge`).set(v ? { "If-Match": v } : {}).send({ facts: [] });
      expect([visitor.status, Object.keys(visitor.body)]).toEqual([401, ["error"]]);
    }
    await publishFixtures(c.case);
    const player = { Authorization: `Bearer ${tok.player}` };
    expect((await request(app).post(`/api/cases/${c.case}/open`).set(player)).status).toBe(200);
    for (const path of ["file", "people", `people/${c.person}`, "statements", "social", "evidence", "notes", "timeline", "board", "points", "notifications", "interviews", `interviews/${c.person}`]) {
      const r = await request(app).get(`/api/cases/${c.case}/${path}`).set(player);
      expect(r.status, path).toBe(200);
      const body = JSON.stringify(r.body);
      expect(body, path).not.toContain(SECRET);
      expect(body, path).not.toMatch(/sheet_version|look_version|personality_prompt|speaking_style|fact_text|disclosure|is_truthful/);
    }
  });
});
