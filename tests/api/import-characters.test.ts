import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { makeCaseReachable, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";
import { signToken } from "../../src/utils/jwt.js";
import { FAULTY, withCharacterSheets } from "../importer/faulty-characters.js";

/* Character Sheets (Part C, section 8) through the import API: preview → commit → Characters page, and
   what players get. Neon test branch only (test-database.ts); its own users and TEST-CHR-… cases,
   deleted at the end. */

const app = createApp();
const EXAMPLE = readFileSync("tests/importer/template/QADIYA_Case_Example.docx");
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-CHR-${RUN}`;
const T = { timeout: 90_000 };
const user = (role: "admin" | "investigator") => {
  const name = `chr_${role}_${RUN.toLowerCase()}`;
  return prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() }, select: { user_id: true } });
};
const userIds: bigint[] = [];
let admin = "", player = "";
let original: any;                                              // the signed original of the file under test
let original0: any;
let x0: any;                                                    // the example, as the preview read it

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const numbered = (n: string, change: (x: any) => void = () => {}) => {
  original = original0;
  const x = structuredClone(x0); x.case.case_number = `${PREFIX}-${n}`; change(x); return x;
};
const post = (what: "validate" | "commit", extraction: unknown) =>
  what === "commit" ? commitConfirmed(app, admin, original, extraction)
    : request(app).post("/api/admin/cases/import/validate").set(auth(admin)).send({ original, extraction });
const errorsOf = (r: any) => r.body.problems.filter((p: any) => p.level === "error").map((p: any) => p.code);
// the cases of the other tests have the same title at the same time (SAME_TITLE_EXISTS, see draft-reopen.test.ts)
const problemsOf = (r: any) => r.body.problems.filter((p: any) => p.code !== "SAME_TITLE_EXISTS");
const warningsOf = (r: any) => problemsOf(r).filter((p: any) => p.level === "warning").map((p: any) => p.code);
const saved = (caseId: string) => prisma.persons.findMany({
  where: { case_id: BigInt(caseId) }, orderBy: { display_order: "asc" },
  select: { person_id: true, code: true, personality_prompt: true, speaking_style: true, voice_name: true, appearance: true, is_interrogable: true,
            character_knowledge: { orderBy: { knowledge_id: "asc" }, select: { fact_text: true, disclosure: true, is_truthful: true, clues: { select: { code: true, case_id: true, evidence_id: true } } } } },
});

beforeAll(async () => {
  const [a, p] = [await user("admin"), await user("investigator")];
  userIds.push(a.user_id, p.user_id);
  admin = signToken({ sub: String(a.user_id), role: "admin" });
  player = signToken({ sub: String(p.user_id), role: "investigator" });
  const r = await request(app).post("/api/admin/cases/import/preview").set(auth(admin)).attach("file", EXAMPLE, "example.docx");
  expect(r.status).toBe(200);
  x0 = r.body.extraction;
  original = original0 = r.body.original;
}, 60_000);

afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { user_id: { in: userIds } } });
}, 60_000);

describe("validate: voice, look and limits", () => {
  it("the example is ready, with no problem about its characters", T, async () => {
    const r = await post("validate", numbered("V"));
    expect(r.body.ready).toBe(true);
    expect(problemsOf(r)).toEqual([]);
  });

  it("no voice is a warning, on an existing sheet only; an unknown voice is an error", T, async () => {
    const none = await post("validate", numbered("V", (x) => { x.characters[0].voice_name = null; }));
    expect([none.body.ready, warningsOf(none), errorsOf(none)]).toEqual([true, ["VOICE_NOT_SET"], []]);
    const noSheets = await post("validate", numbered("V", (x) => { x.characters = []; }));
    expect([noSheets.body.ready, noSheets.body.problems]).toEqual([true, []]);
    const older = await post("validate", numbered("V", (x) => { delete x.characters; }));
    expect([older.body.ready, older.body.problems]).toEqual([true, []]);
    for (const v of ["Rami", "", "Charon2", "default"]) {
      const bad = await post("validate", numbered("V", (x) => { x.characters[0].voice_name = v; }));
      expect([bad.body.ready, errorsOf(bad)], v).toEqual([false, ["UNKNOWN_VOICE"]]);
      expect(bad.body.problems[0].path).toBe("characters.0.voice_name");
    }
  });

  it("a wrong look, a text that is too long and too many facts are errors", T, async () => {
    for (const look of [{ hair_style: "curly" }, { skin_tone: "brown" }, { glasses: "maybe" }, { hat: "red" }]) {
      const r = await post("validate", numbered("V", (x) => { x.characters[0].appearance = look; }));
      expect([r.body.ready, errorsOf(r)], JSON.stringify(look)).toEqual([false, ["BAD_APPEARANCE"]]);
    }
    const long = await post("validate", numbered("V", (x) => { x.characters[0].personality = "a".repeat(4001); x.characters[0].facts[0].fact = "b".repeat(1001); }));
    expect(errorsOf(long)).toEqual(["TOO_LONG", "TOO_LONG"]);
    const many = await post("validate", numbered("V", (x) => { x.characters[1].facts = Array.from({ length: 51 }, () => x.characters[1].facts[0]); }));
    expect(errorsOf(many)).toEqual(["TOO_MANY_FACTS"]);
  });

  it("a sheet of the victim is a warning (the victim is not interviewed)", T, async () => {
    const r = await post("validate", numbered("V", (x) => { x.characters[1].person = x.case.victim; }));
    expect([r.body.ready, warningsOf(r)]).toEqual([true, ["CHARACTER_NOT_INTERROGABLE"]]);
  });
});

describe("a Word file with mistakes in its character sheets", () => {
  let f0: any, first: any, originalF: any;
  const faulty = (n: string, change: (x: any) => void = () => {}) => {
    original = originalF;
    const x = structuredClone(f0); x.case.case_number = `${PREFIX}-${n}`; change(x); return x;
  };
  const cases = () => prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } });
  const open = (x: any) => x.characters_rejected.filter((r: any) => !r.removed);
  const find = (x: any, text: string) => x.characters_rejected.find((r: any) => r.original.includes(text));

  beforeAll(async () => {
    const r = await request(app).post("/api/admin/cases/import/preview").set(auth(admin)).attach("file", await withCharacterSheets(FAULTY), "faulty.docx");
    expect(r.status).toBe(200);
    first = r.body; f0 = r.body.extraction; originalF = r.body.original;
  }, 60_000);

  it("the preview shows every mistake at its place; none of them is an issue that can be dismissed", () => {
    expect(first.ready).toBe(false);
    const errors = first.problems.filter((p: any) => p.level === "error" && p.code !== "CASE_NUMBER_EXISTS");
    expect(new Set(errors.map((p: any) => p.code))).toEqual(new Set(["CHARACTER_WITHOUT_NAME", "UNKNOWN_CHARACTER", "DUPLICATE_CHARACTER", "BAD_FACTS_TABLE",
      "UNKNOWN_CHARACTER_FIELD", "DUPLICATE_CHARACTER_FIELD", "FACT_WITHOUT_TEXT", "BAD_DISCLOSURE", "BAD_TRUTH", "REVEAL_MISSING", "REVEAL_NOT_ALLOWED",
      "REVEAL_SEVERAL_REFS", "REVEAL_STATEMENT", "UNKNOWN_REVEAL_REF", "UNKNOWN_VOICE", "BAD_APPEARANCE"]));
    for (const p of errors) expect(p.path, p.code).toMatch(/^characters(_rejected)?\.\d+/);
    expect(f0.issues.filter((i: any) => i.level === "error")).toEqual([]);
    expect(f0.characters.map((c: any) => [c.person, c.facts.length])).toEqual([["P-02", 2]]);
    expect(find(f0, "Hatem Salih")).toMatchObject({ kind: "sheet", sheet: { voice_name: "Puck", facts: [{ fact: "I found Mr. Saeed on the floor." }] }, inner: [{ kind: "fact" }] });
  });

  it("dropping every issue does not let a rejected item through; nothing is written", T, async () => {
    const before = await cases();
    const x = faulty("DROP", (y) => { y.issues = []; y.characters[0].voice_name = "Charon"; y.characters[0].appearance = null; });
    const v = await post("validate", x);
    expect([v.body.ready, new Set(v.body.problems.filter((p: any) => p.level === "error").map((p: any) => p.path.split(".")[0]))]).toEqual([false, new Set(["characters_rejected"])]);
    expect((await post("commit", x)).status).toBe(422);
    // one single item left, or one whose reasons, text or shape were taken away, is refused as well
    const last = (r: any) => faulty("DROP", (y) => { y.issues = []; y.characters = []; y.characters_rejected = [r]; });
    const item = find(f0, "I owe money");
    for (const r of [item, find(f0, "Hatem Salih"), { ...item, reasons: [] }, { ...item, removed: true, reasons: [] }, { ...item, removed: true, original: "" }, { removed: true }]) {
      const c = await post("commit", last(r));
      expect(c.status, JSON.stringify(r).slice(0, 80)).toBe(422);
      expect(c.body.problems.some((p: any) => p.level === "error" && p.path.startsWith("characters_rejected.0"))).toBe(true);
    }
    expect(await cases()).toBe(before);
  });

  it("corrected and removed on purpose: the corrections are saved, and the result names what was removed", T, async () => {
    const x = faulty("FIX", (y) => {
      const rami = y.characters[0];
      rami.voice_name = "Charon"; rami.appearance = { ...rami.appearance, hair_style: "short" };
      const take = (text: string) => { const i = y.characters_rejected.findIndex((r: any) => r.original.includes(text)); return y.characters_rejected.splice(i, 1)[0]; };
      const parked = take("I parked in the alley").draft;
      rami.facts.push({ ...parked, truthful: true, revealed_by: { kind: "evidence", key: "E-03" } });
      const debts = take("I owe money").draft;
      rami.facts.push({ ...debts, disclosure: "never" });
      const h = take("Hatem Salih");
      y.characters.push({ person: "P-03", ...h.sheet, source: h.source });
      y.characters_rejected.push(...h.inner.map((n: any) => ({ ...n, person: "P-03" })));
      y.characters[1].facts.push({ ...take("Rami argued").draft, truthful: true });
      for (const r of y.characters_rejected) r.removed = true;
    });
    const count = open(f0).length;
    expect(x.characters_rejected).toHaveLength(count - 3);
    const r = await post("commit", x);
    expect(r.status, JSON.stringify(r.body).slice(0, 600)).toBe(201);
    expect(r.body.counts).toMatchObject({ character_sheets: 2, character_knowledge: 6 });
    const people = await saved(r.body.caseId);
    const facts = (code: string) => people.find((p) => p.code === code)!.character_knowledge.map((k) => [k.fact_text, k.disclosure, k.is_truthful, k.clues?.code ?? null]);
    expect(facts("P-02")).toEqual([["I was asleep at home.", "free", false, null], ["I never went near the bakery.", "on_confront", false, "CL-E03"],
      ["I parked in the alley behind the bakery.", "on_confront", true, "CL-E03"], ["I owe money to three people.", "never", true, null]]);
    expect(facts("P-03")).toEqual([["I found Mr. Saeed on the floor.", "free", true, null], ["Rami argued with his father.", "free", true, null]]);
    expect(people.find((p) => p.code === "P-03")).toMatchObject({ personality_prompt: "Honest and shy.", voice_name: "Puck" });
    const gone = r.body.notSaved.filter((n: any) => n.reason.startsWith("removed by the admin"));
    expect(gone).toHaveLength(count - 3);
    expect(gone.some((n: any) => n.text.includes("Nervous and quick to anger."))).toBe(true);
    expect(people.flatMap((p) => p.character_knowledge).some((k) => k.fact_text === "I wear size 43.")).toBe(false);
  });

  it("a correction is checked like the rest: no invented exhibit, no missing value", T, async () => {
    const ready = (change: (fact: any) => void) => numbered("CHK", (y) => { const f = { ...find(f0, "I parked").draft, truthful: true, revealed_by: { kind: "evidence", key: "E-03" } }; change(f); y.characters[0].facts.push(f); });
    expect((await post("validate", ready(() => {}))).body.ready).toBe(true);
    for (const change of [(f: any) => { f.revealed_by.key = "E-99"; }, (f: any) => { f.revealed_by = null; }, (f: any) => { f.truthful = null; }, (f: any) => { f.disclosure = null; },
      (f: any) => { f.disclosure = "free"; }, (f: any) => { f.fact = "  "; }]) {
      const r = await post("commit", ready(change));
      expect(r.status).toBe(422);
      expect(r.body.problems.some((p: any) => p.level === "error" && p.path.startsWith("characters.0.facts.4"))).toBe(true);
    }
  });

  it("a player cannot use the review routes", T, async () => {
    for (const what of ["validate", "commit"]) expect((await request(app).post(`/api/admin/cases/import/${what}`).set(auth(player)).send({ extraction: f0 })).status).toBe(403);
    expect((await request(app).post("/api/admin/cases/import/preview").set(auth(player)).attach("file", EXAMPLE, "x.docx")).status).toBe(403);
  });
});

describe("what a sheet needs cannot be deleted under it", () => {
  const refused = async (path: string, change: (x: any) => void) => {
    const x = numbered("DEL", change);
    const r = await post("commit", x);
    expect(r.status, path).toBe(422);
    expect(r.body.problems.filter((p: any) => p.level === "error").map((p: any) => p.path)).toContain(path);
  };
  it("a person, an exhibit, a post or a clue that a sheet uses: refused at the fact, nothing written", T, async () => {
    const before = await prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } });
    const by = (kind: string, key: string) => (x: any) => { x.characters[0].facts[1].revealed_by = { kind, key }; };
    const at = "characters.0.facts.1.revealed_by.key";
    await refused("characters.1.person", (x) => { x.persons = x.persons.filter((p: any) => p.key !== "P-03"); });
    await refused(at, (x) => { x.evidence = x.evidence.filter((e: any) => e.key !== "E-03"); });
    await refused(at, (x) => { by("post", "POST-01")(x); x.posts = x.posts.filter((p: any) => p.key !== "POST-01"); });
    await refused(at, (x) => { by("clue", "CL-E04-E05")(x); x.clue_candidates = x.clue_candidates.filter((c: any) => c.key !== "CL-E04-E05"); });
    await refused("characters_rejected.0.person", (x) => {
      x.characters_rejected = [{ kind: "field", person: "P-99", source: "C1", original: "Mood: sad", label: "Mood", value: "sad", reasons: [{ code: "UNKNOWN_CHARACTER_FIELD", message: "x" }] }];
    });
    expect(await prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } })).toBe(before);
  });
});

describe("a Lie told When Confronted", () => {
  it("is a warning at the fact, and does not stop the import", T, async () => {
    const r = await post("validate", numbered("LIE", (x) => { x.characters[0].facts[1].truthful = false; }));
    expect(r.body.ready).toBe(true);
    expect(problemsOf(r)).toEqual([expect.objectContaining({ level: "warning", code: "LIE_WHEN_CONFRONTED", path: "characters.0.facts.1.truthful" })]);
  });
});

describe("commit", () => {
  let caseId = "";

  it("saves who they are, the voice, the look, and every fact with its own clue", T, async () => {
    const x = numbered("A", (y) => {
      y.characters[0].voice_name = "charon";                                                                  // any case → the exact name
      y.characters[1].facts.push(
        { fact: "I saw the post.", disclosure: "on_confront", truthful: true, revealed_by: { kind: "post", key: "POST-01" } },
        { fact: "I moved the drawer.", disclosure: "on_confront", truthful: false, revealed_by: { kind: "evidence", key: "E-05" } },   // only part of a pair clue
        { fact: "I moved it twice.", disclosure: "on_confront", truthful: true, revealed_by: { kind: "evidence", key: "E-05" } },
        { fact: "The shoes match.", disclosure: "on_confront", truthful: true, revealed_by: { kind: "clue", key: "CL-E04-E05" } });
    });
    const r = await post("commit", x);
    expect(r.status, JSON.stringify(r.body).slice(0, 500)).toBe(201);
    caseId = r.body.caseId;
    expect(r.body.counts).toMatchObject({ character_sheets: 2, character_knowledge: 10 });

    const people = await saved(caseId);
    const by = (code: string) => people.find((p) => p.code === code)!;
    expect(by("P-02")).toMatchObject({
      personality_prompt: x0.characters[0].personality, speaking_style: x0.characters[0].speaking_style, voice_name: "Charon",
      appearance: { skin_tone: "#C68642", hair_style: "short", hair_color: "#2B1B10", facial_hair: "beard", headwear: "none", glasses: false, shirt_color: "#1F3A5F" },
    });
    const facts = (code: string) => by(code).character_knowledge.map((k) => [k.disclosure, k.is_truthful, k.clues?.code ?? null]);
    expect(facts("P-02")).toEqual([["free", false, null], ["on_confront", true, "CL-E03"], ["on_confront", true, "BOOK-DIARY-01"], ["never", true, null]]);
    expect(facts("P-03")).toEqual([["free", true, null], ["free", true, null],
      ["on_confront", true, "CL-POST01"], ["on_confront", false, "CL-E05"], ["on_confront", true, "CL-E05"], ["on_confront", true, "CL-E04-E05"]]);
    // the others get nothing: no voice, no look, no facts are made up
    for (const code of ["P-01", "P-04"])
      expect(by(code)).toMatchObject({ personality_prompt: null, speaking_style: null, voice_name: null, appearance: null, character_knowledge: [] });

    // every clue is of this case, once, and the one that was made points to the real exhibit
    const clues = await prisma.clues.findMany({ where: { case_id: BigInt(caseId) }, select: { code: true, evidence_items: { select: { code: true } } } });
    expect(new Set(clues.map((c) => c.code)).size).toBe(clues.length);
    expect(clues.find((c) => c.code === "CL-E05")?.evidence_items?.code).toBe("E-05");
    const before = new Set([...x0.clue_candidates.map((c: any) => c.key), ...x0.containers.map((c: any) => c.key)]);
    expect(clues.map((c) => c.code).filter((c) => !before.has(c))).toEqual(["CL-E05"]);
  });

  it("the Characters page reads it, and it can be saved there again", T, async () => {
    const r = await request(app).get(`/api/admin/cases/${caseId}/knowledge`).set(auth(admin));
    expect(r.status).toBe(200);
    const rami = r.body.persons.find((p: any) => p.code === "P-02");
    expect(rami.facts.map((f: any) => f.reveal_clue?.code ?? null)).toEqual([null, "CL-E03", "BOOK-DIARY-01", null]);
    const put = await request(app).put(`/api/admin/persons/${rami.person_id}/knowledge`).set(auth(admin)).set("If-Match", rami.sheet_version).send({
      personality_prompt: rami.personality_prompt,
      facts: rami.facts.map((f: any) => ({ knowledge_id: f.knowledge_id, fact_text: f.fact_text, disclosure: f.disclosure, is_truthful: f.is_truthful, reveal_clue_id: f.reveal_clue?.clue_id ?? null })),
    });
    expect(put.status, JSON.stringify(put.body).slice(0, 300)).toBe(200);
    const look = await request(app).put(`/api/admin/persons/${rami.person_id}/knowledge`).set(auth(admin)).set("If-Match", rami.look_version)
      .send({ voice_name: "Charon", appearance: { hair_style: "short" } });
    expect(look.status, JSON.stringify(look.body).slice(0, 300)).toBe(200);
  });

  it("a wrong reference writes nothing at all: no case, no clue", T, async () => {
    const cases = await prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } });
    const bad: [string, (x: any) => void][] = [
      ["evidence", (x) => { x.characters[0].facts[1].revealed_by = { kind: "evidence", key: "E-99" }; }],
      ["clue", (x) => { x.characters[0].facts[1].revealed_by = { kind: "clue", key: "CL-MADEUP" }; }],
      ["missing", (x) => { x.characters[0].facts[1].revealed_by = null; }],
      ["person", (x) => { x.characters[0].person = "P-99"; }],
      ["voice", (x) => { x.characters[0].voice_name = "Nobody"; }],
      ["truth", (x) => { delete x.characters[0].facts[0].truthful; }],
    ];
    for (const [what, change] of bad) expect((await post("commit", numbered("BAD", change))).status, what).toBe(422);
    expect(await prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } })).toBe(cases);
    expect(await prisma.clues.count({ where: { code: "CL-MADEUP" } })).toBe(0);
  });

  it("a failure while the sheets are written rolls the whole case back", T, async () => {
    // a NUL character passes the text rules but PostgreSQL refuses it: it fails at the LAST step of the transaction
    const r = await post("commit", numbered("ROLL", (x) => { x.characters[1].facts[1].fact = "broken \u0000 text"; }));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.cases.count({ where: { case_number: `${PREFIX}-ROLL` } })).toBe(0);
  });

  it("a case without sheets saves as before: no voice, no look, no knowledge, no extra clue", T, async () => {
    const r = await post("commit", numbered("OLD", (x) => { delete x.characters; }));
    expect(r.status).toBe(201);
    expect(r.body.counts).toMatchObject({ character_sheets: 0, character_knowledge: 0, clues: new Set([...x0.clue_candidates, ...x0.containers].map((c: any) => c.key)).size });
    for (const p of await saved(r.body.caseId))
      expect(p).toMatchObject({ personality_prompt: null, speaking_style: null, voice_name: null, appearance: null, character_knowledge: [] });
  });

  it("players never get a fact, a personality or a way of speaking", T, async () => {
    const id = BigInt(caseId);
    await prisma.crime_scenes.updateMany({ where: { case_id: id }, data: { image_url: "https://example.test/scene.jpg" } });
    await prisma.evidence_items.updateMany({ where: { case_id: id, media_type: { in: ["image", "video"] } }, data: { file_url: "https://example.test/evidence.bin" } });
    await makeCaseReachable(id);
    const published = await request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth(admin));
    expect(published.status, JSON.stringify(published.body).slice(0, 600)).toBe(200);

    const people = await saved(caseId);
    const rami = people.find((p) => p.code === "P-02")!;
    const get = (path: string) => request(app).get(`/api/cases/${caseId}${path}`).set(auth(player));
    const opened = await request(app).post(`/api/cases/${caseId}/open`).set(auth(player));
    expect(opened.status).toBe(200);
    const sent = [JSON.stringify(opened.body)];
    for (const path of ["/file", "/people", `/people/${rami.person_id}`, "/statements", "/social", "/evidence", "/notes", "/timeline", "/board", "/notifications", "/interviews", `/interviews/${rami.person_id}`]) {
      const r = await get(path);
      expect(r.status, path).toBe(200);
      sent.push(JSON.stringify(r.body));
    }
    const secrets = people.flatMap((p) => [p.personality_prompt, p.speaking_style, ...p.character_knowledge.map((k) => k.fact_text)]).filter((s): s is string => !!s);
    expect(secrets.length).toBeGreaterThan(10);
    for (const s of [...secrets, "personality_prompt", "speaking_style", "character_knowledge", "is_truthful", "disclosure", "reveal_clue"])
      expect(sent.join("\n")).not.toContain(s);

    // and the admin's own routes refuse a player
    expect((await request(app).get(`/api/admin/cases/${caseId}/knowledge`).set(auth(player))).status).toBe(403);
  });
});
