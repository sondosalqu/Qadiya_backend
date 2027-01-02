import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import request from "supertest";

/* What the admin needs to set up the Forensic Lab without touching the database: regions on post
   pictures, comparison pairs, clues of his own, and the publish checks of all that. And the player's
   side of it: saving a post's picture, reading a digital file that is a picture.
   The image service is a mock. Runs on the Neon test branch; removes its cases at the end. */

const ai = vi.hoisted(() => ({ ocrImage: vi.fn(), compareImages: vi.fn() }));
vi.mock("../../src/services/ai.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/ai.service.js")>()),
  cropImage: vi.fn(async () => ({ png: Buffer.from("crop bytes"), width: 10, height: 10 })),
  ocrImage: ai.ocrImage,
}));
const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { signToken } = await import("../../src/utils/jwt.js");
const { uploadDir } = await import("../../src/services/storage.service.js");
const { publishFixtures, purgeTestCases } = await import("./fixtures.js");

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const made: string[] = [];
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const base = (k = "case") => `/api/admin/cases/${need(k)}`;
const file = (ext = "png") => {
  const key = `${randomUUID()}.${ext}`;
  writeFileSync(path.join(uploadDir, key), Buffer.from(`lab setup ${key}`));
  made.push(key);
  return `/media/${key}`;
};
const box = (x: number, y: number, w: number, h: number, more: object = {}) => ({ region_type: "object", x, y, w, h, title: "", ...more });
const get = async () => (await request(app).get(`${base()}/comparison-rules`).set(auth("admin"))).body;
const check = async () => (await request(app).get(`${base()}/publish-check`).set(auth("admin"))).body;
const pair = (a: string, b: string, clue: string, min = 0.6) => ({ region_a_id: String(need(a)), region_b_id: String(need(b)), min_similarity: min, result_clue_id: String(need(clue)) });

beforeAll(async () => {
  mkdirSync(uploadDir, { recursive: true });
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"]] as const) {
    const name = `ls_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true } })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  for (const k of ["case", "other"])
    ids[k] = (await prisma.cases.create({ data: { case_number: `TEST-LS-${k}-${RUN}`, title: `Lab ${k}`, case_type: "theft", created_by: need("u_admin") }, select: { case_id: true } })).case_id;
  const c = need("case");
  ids.p = (await prisma.persons.create({ data: { case_id: c, code: "P-01", full_name: "Dana Qasem", person_role: "suspect", personality_prompt: "Calm" }, select: { person_id: true } })).person_id;
  ids.ph = (await prisma.persons.create({ data: { case_id: c, code: "P-02", full_name: "Hidden Hani", person_role: "suspect", is_hidden_initially: true }, select: { person_id: true } })).person_id;
  const post = async (k: string, person: string, image: string | null, hidden = false) => {
    ids[k] = (await prisma.social_posts.create({ data: { case_id: c, person_id: need(person), code: k.toUpperCase(), caption: `Caption of ${k}`, image_url: image, is_hidden_initially: hidden }, select: { post_id: true } })).post_id;
  };
  await post("post", "p", file("jpg"));
  await post("text", "p", null);
  await post("secret", "ph", file("jpg"));
  const ev = async (k: string, code: string, media: string, url: string | null, more: object = {}) => {
    ids[k] = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", code, title: `Item ${code}`, media_type: media, file_url: url, ...more }, select: { evidence_id: true } })).evidence_id;
  };
  ids.scene = (await prisma.crime_scenes.create({ data: { case_id: c, code: "room", title: "Room", image_url: file() }, select: { scene_id: true } })).scene_id;
  const clue = async (k: string, code: string, where = "case") => {
    ids[k] = (await prisma.clues.create({ data: { case_id: need(where), code, title: `Clue ${code}` }, select: { clue_id: true } })).clue_id;
  };
  await clue("usb", "DEV-USB-01"); await clue("bag", "CL-01");
  await prisma.clues.create({ data: { case_id: need("case"), code: "CL-E01-POST", title: "The bag in both photos is the same", description: "listed as principal evidence" } }); await clue("foreign", "CL-09", "other");
  await ev("photo", "E-01", "object", file());
  await ev("noFile", "E-02", "object", null);
  await ev("log", "E-03", "digital", file(), { container_clue_id: need("usb") });
  await ev("dump", "E-04", "digital", "/media/dump.bin", { container_clue_id: need("usb") });
  await ev("hiddenLog", "E-05", "digital", file(), { container_clue_id: need("usb"), is_hidden_initially: true });
  await ev("prize", "E-06", "object", file(), { is_hidden_initially: true });
  await prisma.image_regions.create({ data: { case_id: c, scene_id: need("scene"), region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: need("usb"), observed_details: "A USB stick. On the desk." } });
}, 60_000);

afterAll(async () => {
  try {
    const own = await prisma.evidence_items.findMany({ where: { case_id: { in: [ids.case].filter(Boolean) as bigint[] }, origin_type: "investigator" }, select: { file_url: true } });
    for (const o of own) if (o.file_url?.startsWith("findings/")) rmSync(path.join(uploadDir, o.file_url), { force: true });
    await purgeTestCases({ prefix: "TEST-LS-", suffix: RUN });
    await prisma.users.deleteMany({ where: { user_id: { in: ["admin", "a", "b"].map((k) => ids[`u_${k}`]).filter((v): v is bigint => typeof v === "bigint") } } });
  } finally {
    for (const k of made) rmSync(path.join(uploadDir, k), { force: true });
    await prisma.$disconnect();
  }
}, 60_000);

describe("regions on a post's picture", () => {
  it("the region page lists posts, and digital / object files that are pictures", T, async () => {
    const r = await request(app).get(`/api/admin/analysis/cases/${need("case")}/regions`).set(auth("admin"));
    expect(r.status).toBe(200);
    expect(r.body.posts.map((p: any) => [p.code, p.author, !!p.image_url])).toEqual([["POST", "Dana Qasem", true], ["TEXT", "Dana Qasem", false], ["SECRET", "Hidden Hani", true]]);
    expect(r.body.files.map((f: any) => f.code)).toEqual(["E-01", "E-03", "E-05", "E-06"]);                  // not E-02 (no file) nor E-04 (not a picture)
  });

  it("they are saved, updated and read back; text, a container, another case's clue and a post without a picture are refused", T, async () => {
    const put = (k: string, regions: object[], who = "admin") => request(app).put(`/api/admin/analysis/posts/${need(k)}/regions`).set(auth(who)).send({ regions });
    expect((await put("post", [], "a")).status).toBe(403);
    const ok = await put("post", [box(0.4, 0.4, 0.3, 0.4, { title: "Green bag", clue_id: String(need("bag")) })]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    ids.rPost = BigInt(ok.body.regions[0].region_id);
    const again = await put("post", [{ ...ok.body.regions[0], clue_id: null }]);
    expect(again.body.regions).toMatchObject([{ region_id: String(need("rPost")), title: "Green bag", clue_id: null }]);
    for (const [k, regions, code] of [
      ["post", [box(0, 0, 0.2, 0.2, { region_type: "text", revealed_text: "x" })], "TEXT_ON_POST"],
      ["post", [box(0, 0, 0.2, 0.2, { region_type: "area", clue_id: String(need("usb")) })], "CONTAINER_ON_POST"],
      ["post", [box(0, 0, 0.2, 0.2, { clue_id: String(need("foreign")) })], "CLUE_NOT_IN_CASE"],
      ["text", [box(0, 0, 0.2, 0.2)], "POST_WITHOUT_PICTURE"],
    ] as const) {
      const r = await put(k, [...regions]);
      expect([r.status, r.body.error.code]).toEqual([422, code]);
    }
    const e = await request(app).put(`/api/admin/analysis/evidence/${need("photo")}/regions`).set(auth("admin")).send({ regions: [box(0.1, 0.1, 0.5, 0.5, { title: "Bag on the chair" })] });
    ids.rPhoto = BigInt(e.body.regions[0].region_id);
    const n = await request(app).put(`/api/admin/analysis/evidence/${need("noFile")}/regions`).set(auth("admin")).send({ regions: [box(0.1, 0.1, 0.5, 0.5)] });
    ids.rNoFile = BigInt(n.body.regions[0].region_id);
  });
});

describe("comparison pairs", () => {
  it("admin only; every part of a pair is checked", T, async () => {
    expect((await request(app).get(`${base()}/comparison-rules`).set(auth("a"))).status).toBe(403);
    expect((await request(app).post(`${base()}/comparison-rules`).set(auth("a")).send(pair("rPhoto", "rPost", "bag"))).status).toBe(403);
    for (const [body, status, code] of [
      [pair("rPhoto", "rPhoto", "bag"), 422, "VALIDATION_ERROR"],
      [pair("rPhoto", "rPost", "bag", 1.4), 422, "VALIDATION_ERROR"],
      [pair("rPhoto", "rNoFile", "bag"), 422, "REGION_NOT_COMPARABLE"],
      [pair("rPhoto", "rPost", "foreign"), 422, "CLUE_NOT_IN_CASE"],
      [pair("rPhoto", "rPost", "usb"), 422, "CLUE_IS_CONTAINER"],
      [{ ...pair("rPhoto", "rPost", "bag"), region_b_id: "999999999" }, 422, "REGION_NOT_IN_CASE"],
    ] as const) {
      const r = await request(app).post(`${base()}/comparison-rules`).set(auth("admin")).send(body);
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      expect(r.body.error.code).toBe(code);
    }
    const now = await get();
    expect(now.rules).toEqual([]);
    // what the case file said matches, read from the clue the importer made of it ("CL-E01-POST")
    expect(now.suggestions).toMatchObject([{ clue: { code: "CL-E01-POST" }, a: { kind: "evidence", code: "E-01" }, b: { kind: "post", code: "POST" }, regions: [1, 1] }]);
  });

  it("a clue of the admin's own: numbered by the server, removable while unused; clues of the file stay", T, async () => {
    const add = await request(app).post(`${base()}/clues`).set(auth("admin")).send({ title: "The same green bag", evidence_id: String(need("photo")) });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(add.body.clue).toMatchObject({ code: "CL-X01", evidence: { code: "E-01" }, reveals: [], in_solution: false });
    ids.same = BigInt(add.body.clue.clue_id);
    const two = await request(app).post(`${base()}/clues`).set(auth("admin")).send({ title: "Unused" });
    expect(two.body.clue.code).toBe("CL-X02");
    expect((await request(app).delete(`${base()}/clues/${two.body.clue.clue_id}`).set(auth("admin"))).status).toBe(204);
    const fixed = await request(app).delete(`${base()}/clues/${need("bag")}`).set(auth("admin"));
    expect([fixed.status, fixed.body.error.code]).toEqual([409, "CLUE_FROM_CASE_FILE"]);
  });

  it("create, the same two regions again (either order) 409, change and delete with the version seen", T, async () => {
    const r = await request(app).post(`${base()}/comparison-rules`).set(auth("admin")).send(pair("rPhoto", "rPost", "same"));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.rule).toMatchObject({ mode: "match", min_similarity: 0.6, result_clue: { code: "CL-X01" } });
    expect(r.body.rule.hints.join(" ")).toContain("small");                      // 0.3 x 0.4 of the post: a whole-picture comparison does not count
    expect(r.body.rule.hints.join(" ")).toContain("reveals nothing yet");
    ids.rule = BigInt(r.body.rule.rule_id);
    const twice = await request(app).post(`${base()}/comparison-rules`).set(auth("admin")).send(pair("rPost", "rPhoto", "bag"));
    expect([twice.status, twice.body.error.code]).toEqual([409, "COMPARISON_EXISTS"]);

    const url = `${base()}/comparison-rules/${need("rule")}`;
    expect((await request(app).put(url).set(auth("admin")).send(pair("rPhoto", "rPost", "same", 0.5))).status).toBe(428);
    const up = await request(app).put(url).set(auth("admin")).set("If-Match", r.body.rule.version).send(pair("rPhoto", "rPost", "same", 0.5));
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    const old = await request(app).delete(url).set(auth("admin")).set("If-Match", r.body.rule.version);
    expect([old.status, old.body.error.code]).toEqual([409, "DRAFT_CHANGED"]);
    expect((await get()).rules).toHaveLength(1);
  });

  it("a region drawn while making the pair: saved with it, and nothing stays when the pair is refused", T, async () => {
    const draw = (kind: string, id: string, more: object = {}) => ({ kind, id: String(need(id)), x: 0.5, y: 0.5, w: 0.2, h: 0.2, title: "Torn strap.", min_overlap: 0.3, ...more });
    const regions = () => prisma.image_regions.count({ where: { case_id: need("case") } });
    const sources = (await get()).options.sources as { kind: string; id: string }[];
    const has = (kind: string, id: string) => sources.some((s) => s.kind === kind && s.id === String(need(id)));
    expect([has("scene", "scene"), has("evidence", "photo"), has("post", "post")]).toEqual([true, true, true]);
    expect([has("evidence", "noFile"), has("evidence", "dump"), has("post", "text")]).toEqual([false, false, false]);

    const before = await regions();
    const send = (body: object) => request(app).post(`${base()}/comparison-rules`).set(auth("admin")).send(body);
    const body = { region_a_id: draw("evidence", "photo"), region_b_id: draw("post", "post"), min_similarity: 0.6, result_clue_id: String(need("bag")) };
    expect((await send({ ...body, result_clue_id: String(need("foreign")) })).status).toBe(422);
    expect((await send({ ...body, region_b_id: draw("evidence", "noFile") })).body.error.code).toBe("SOURCE_NOT_IN_CASE");
    expect((await send({ ...body, region_b_id: draw("post", "post", { x: 0.9 }) })).status).toBe(422);
    expect(await regions()).toBe(before);

    const r = await send(body);
    expect(r.status).toBe(201);
    expect(r.body.rule.region_a).toMatchObject({ label: "Torn strap", region_type: "object", x: 0.5, w: 0.2, min_overlap: 0.3, source: { kind: "evidence", code: "E-01" } });
    expect(await regions()).toBe(before + 2);

    await request(app).delete(`${base()}/comparison-rules/${r.body.rule.rule_id}`).set({ ...auth("admin"), "If-Match": r.body.rule.version }).expect(204);
    await prisma.image_regions.deleteMany({ where: { region_id: { in: [BigInt(r.body.rule.region_a.region_id), BigInt(r.body.rule.region_b.region_id)] } } });
  });

  it("a region of a pair is not removed silently, a used clue neither", T, async () => {
    const r = await request(app).put(`/api/admin/analysis/posts/${need("post")}/regions`).set(auth("admin")).send({ regions: [] });
    expect([r.status, r.body.error.code]).toEqual([409, "REGION_IN_COMPARISON"]);
    const c = await request(app).delete(`${base()}/clues/${need("same")}`).set(auth("admin"));
    expect([c.status, c.body.error.code]).toEqual([409, "CLUE_IN_USE"]);
    expect(await prisma.comparison_rules.count({ where: { case_id: need("case") } })).toBe(1);
  });

  it("the publish check: a result that leads nowhere warns; linked to evidence it is fine; a side without a picture blocks", T, async () => {
    const codes = (l: any[]) => l.filter((x) => x.kind === "comparison" || x.item_code === "E-06").map((x) => x.code);
    const first = await check();
    expect(codes(first.warnings)).toEqual(["COMPARISON_LEADS_NOWHERE"]);
    expect(codes(first.problems)).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE"]);

    const rule = await request(app).post(`${base()}/unlock-rules`).set(auth("admin")).send({ trigger_type: "clue_found", trigger_clue_id: String(need("same")), target: { kind: "evidence", id: String(need("prize")) } });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const second = await check();
    expect([codes(second.warnings), codes(second.problems)]).toEqual([[], []]);
    expect((await get()).rules[0].result_clue.reveals).toEqual([{ when: "clue_found", what: "evidence E-06 Item E-06" }]);

    const was = (await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: need("photo") }, select: { file_url: true } })).file_url;
    await prisma.evidence_items.update({ where: { evidence_id: need("photo") }, data: { file_url: null } });
    expect(codes((await check()).problems).sort()).toEqual(["COMPARISON_WITHOUT_PICTURE", "UNREACHABLE"]);
    await prisma.evidence_items.update({ where: { evidence_id: need("photo") }, data: { file_url: was } });
    await prisma.social_posts.update({ where: { post_id: need("post") }, data: { is_hidden_initially: true } });
    expect((await check()).problems.map((p: any) => p.code)).toContain("COMPARISON_UNREACHABLE");
    await prisma.social_posts.update({ where: { post_id: need("post") }, data: { is_hidden_initially: false } });
  });
});

describe("once published: the player", () => {
  const save = (who: string, body: object) => request(app).post("/api/findings").set(auth(who)).send(body);
  const post = (k: string, more: object = {}) => ({ kind: "post", case_id: String(need("case")), post_id: String(need(k)), ...more });

  beforeAll(async () => {
    await request(app).put(`/api/admin/analysis/posts/${need("post")}/regions`).set(auth("admin"))
      .send({ regions: [{ ...box(0.4, 0.4, 0.3, 0.4, { title: "Green bag" }), region_id: String(need("rPost")), clue_id: String(need("bag")) }] });
    await prisma.unlock_rules.create({ data: { case_id: need("case"), trigger_type: "clue_found", trigger_clue_id: need("bag"), unlock_evidence_id: need("hiddenLog") } });
    await publishFixtures(need("case"));
    for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${need("case")}/open`).set(auth(who))).status).toBeLessThan(300);
  }, 60_000);

  it("the pairs and regions of a published case stay as they are", T, async () => {
    const r = await request(app).post(`${base()}/comparison-rules`).set(auth("admin")).send(pair("rPhoto", "rPost", "bag"));
    expect([r.status, r.body.error.code]).toEqual([409, "NOT_A_DRAFT"]);
    expect((await request(app).put(`/api/admin/analysis/posts/${need("post")}/regions`).set(auth("admin")).send({ regions: [box(0, 0, 1, 1)] })).status).toBe(409);
  });

  it("a post's picture is saved once, kept on the server, and is his alone", T, async () => {
    const r = await save("a", post("post"));
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(r.body).toMatchObject({ already_saved: false, notifications: [] });
    const again = await save("a", post("post"));
    expect(again.body).toMatchObject({ finding_id: r.body.finding_id, already_saved: true });
    const [one, two] = await Promise.all([save("b", post("post")), save("b", post("post"))]);      // a double click
    expect(one.body.finding_id).toBe(two.body.finding_id);

    const page = await request(app).get(`/api/cases/${need("case")}/evidence`).set(auth("a"));
    expect(page.body.findings).toMatchObject([{ evidence_id: r.body.finding_id, created_via: "social_clue", description: "Caption of post", from: { post_id: String(need("post")) } }]);
    expect(JSON.stringify(page.body)).not.toContain("clue_id");
  });

  it("the part with the clue gives the clue and fires its rule; drawn again it is the same finding", T, async () => {
    const r = await save("a", post("post", { box: { x: 0.41, y: 0.41, w: 0.3, h: 0.4 } }));
    expect(r.body.already_saved).toBe(false);
    const f = await prisma.findings.findFirstOrThrow({ where: { evidence_id: BigInt(r.body.finding_id) }, select: { clue_id: true, src_post_id: true, created_via: true, progress_id: true } });
    expect(f).toMatchObject({ clue_id: need("bag"), src_post_id: need("post"), created_via: "social_clue" });
    expect(await prisma.progress_unlocks.count({ where: { progress_id: f.progress_id } })).toBe(1);
    expect((await save("a", post("post", { box: { x: 0.4, y: 0.4, w: 0.3, h: 0.4 } }))).body).toMatchObject({ finding_id: r.body.finding_id, already_saved: true });
  });

  it("a hidden author's post, a post without a picture and another case are refused", T, async () => {
    expect((await save("a", post("secret"))).status).toBe(404);
    expect((await save("a", post("text"))).body.error.code).toBe("POST_WITHOUT_PICTURE");
    expect((await save("a", { ...post("post"), case_id: String(need("other")) })).status).toBeGreaterThanOrEqual(403);
  });

  it("a digital file that is a picture is read like a page, only after its device was opened; a data file is not", T, async () => {
    ai.ocrImage.mockResolvedValue({ lang: "en", text: "22:41 card used", confidence: 0.99, low_confidence: false, found_text: true,
      lines: [{ text: "22:41 card used", confidence: 0.99, box: [0.1, 0.1, 0.5, 0.05] }] });
    const lines = (who: string, k: string) => request(app).get(`/api/documents/pages/${need(k)}/lines`).set(auth(who));
    const pick = (k: string) => ({ kind: "text_selection", evidence_id: String(need(k)), x: 0.05, y: 0.05, w: 0.7, h: 0.2 });
    expect((await lines("a", "log")).status).toBe(404);                          // the USB is still closed
    expect((await save("a", pick("log"))).status).toBe(404);
    expect(ai.ocrImage).not.toHaveBeenCalled();
    for (const who of ["a", "b"]) {
      const opened = await request(app).post(`/api/scenes/${need("scene")}/inspect`).set(auth(who)).send({ x: 0.2, y: 0.2 });
      expect(opened.status).toBe(200);
      // the signed link has no extension: the device window learns from `readable` which file can be shown
      const readable = Object.fromEntries(opened.body.device.files.map((f: { evidence_id: string; readable: boolean }) => [f.evidence_id, f.readable]));
      expect(readable[String(need("log"))]).toBe(true);
      expect(readable[String(need("dump"))]).toBe(false);
    }

    const r = await lines("a", "log");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.lines[0].text).toBe("22:41 card used");
    const s = await save("a", pick("log"));
    expect(s.status, JSON.stringify(s.body)).toBeLessThan(300);
    expect(s.body.text).toBe("22:41 card used");
    expect((await save("a", { kind: "file_area", evidence_id: String(need("log")), x: 0.1, y: 0.1, w: 0.3, h: 0.3 })).status).toBeLessThan(300);
    expect((await lines("a", "dump")).body.error.code).toBe("NOT_READABLE");
    expect((await lines("a", "hiddenLog")).status).toBe(200);                     // the post's clue revealed it to A
    expect((await lines("b", "hiddenLog")).status).toBe(404);                     // not to B
    const admin = await request(app).get(`/api/admin/analysis/evidence/${need("log")}/lines`).set(auth("admin"));
    expect(admin.status).toBe(200);
  });
});
