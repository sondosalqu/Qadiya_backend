import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import request from "supertest";

/* Access to files under /media and /uploads (both serve the uploads folder):
   sensitive files (Part B, inside a device, shared with a sensitive row, unknown) only with a
   signed link, public ones as before; links the API sends are signed only after its own checks.
   Runs on the Neon test branch; creates its own case and files and deletes them at the end.

   The guard is mounted with createApp({ protectFiles: true }); the default app is unchanged. */

// signing on for this file only, before the app (and config/env.ts) is loaded
process.env.FILE_URL_SECRET = randomBytes(48).toString("base64url");
const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { signToken } = await import("../../src/utils/jwt.js");
const { uploadDir } = await import("../../src/services/storage.service.js");
const { clearFileAccessCache } = await import("../../src/middleware/protectedFiles.js");
const { normalizeFileKey, signFileKey, verifyFileSignature, signFileLink, FILE_LINK_TTL_SECONDS } =
  await import("../../src/utils/signedFiles.js");
const { env } = await import("../../src/config/env.js");

const guarded = createApp({ protectFiles: true });
const plain = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };

const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const files: Record<string, string> = {};        // name → key (file name inside the uploads folder)
const need = (k: string) => {
  const v = ids[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);   // never an undefined filter
  return v;
};
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const newFile = (name: string) => {
  const key = `${randomUUID()}.png`;
  writeFileSync(path.join(uploadDir, key), Buffer.from(`file ${name} ${RUN}`));
  files[name] = key;
  return key;
};
const signed = (key: string, nowMs?: number) => {
  const { exp, sig } = signFileKey(key.toLowerCase(), nowMs);
  return `exp=${exp}&sig=${sig}`;
};
// a link the API sent → the path to request on the test app
const pathOf = (link: string) => link.replace(env.PUBLIC_BASE_URL.replace(/\/+$/, ""), "");

beforeAll(async () => {
  mkdirSync(uploadDir, { recursive: true });
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"]] as const) {
    const name = `fa_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }

  ids.case = (await prisma.cases.create({
    data: { case_number: `TEST-FA-${RUN}`, title: "File access", case_type: "murder", created_by: need("admin"),
            publish_status: "published", cover_image_url: `/media/${newFile("cover")}` },
    select: { case_id: true },
  })).case_id;
  const c = need("case");

  // the stored forms differ on purpose: "/media/x", "/uploads/x", "x", "http://host/uploads/x"
  await prisma.crime_scenes.create({ data: { case_id: c, title: "Scene", image_url: `/uploads/${newFile("scene")}` } });
  ids.p1 = (await prisma.persons.create({ data: { case_id: c, full_name: "Visible", person_role: "suspect", code: "P-01", photo_url: `/media/${newFile("photo")}` }, select: { person_id: true } })).person_id;
  const shared = newFile("shared");
  ids.p2 = (await prisma.persons.create({ data: { case_id: c, full_name: "Also visible", person_role: "witness", code: "P-02", photo_url: `/media/${shared}` }, select: { person_id: true } })).person_id;
  ids.ph = (await prisma.persons.create({ data: { case_id: c, full_name: "Hidden", person_role: "suspect", code: "P-03", is_hidden_initially: true, photo_url: shared }, select: { person_id: true } })).person_id;
  ids.post = (await prisma.social_posts.create({ data: { case_id: c, person_id: need("p1"), caption: "hidden post", is_hidden_initially: true,
    image_url: `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/uploads/${newFile("hiddenPost")}` }, select: { post_id: true } })).post_id;

  const ev = (code: string, file: string | null, extra: object = {}) =>
    prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", title: code, code, file_url: file, ...extra }, select: { evidence_id: true } });
  await ev("E-01", `/media/${newFile("evidence")}`);
  await ev("E-02", `/media/${newFile("hiddenEvidence")}`, { is_hidden_initially: true });
  ids.device = (await ev("E-03", null, { media_type: "digital" })).evidence_id;
  ids.devClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  await ev("E-04", `/media/${newFile("inDevice")}`, { container_clue_id: need("devClue") });
  await ev("E-05", newFile("legacyInDevice"), { collected_location: "DEV-OLD-01" });       // older seed form: bare key, device in collected_location
  newFile("unknown");                                                                  // no row points to it

  ids.rule = (await prisma.unlock_rules.create({
    data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need("devClue"), unlock_post_id: need("post") }, select: { rule_id: true },
  })).rule_id;
  for (const who of ["a", "b"]) expect((await request(guarded).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
  const pa = await prisma.case_progress.findUniqueOrThrow({ where: { case_id_user_id: { case_id: c, user_id: need("a") } }, select: { progress_id: true } });
  await prisma.progress_unlocks.create({ data: { progress_id: pa.progress_id, rule_id: need("rule") } });
  clearFileAccessCache();
}, 180_000);

afterAll(async () => {
  for (const key of Object.values(files)) rmSync(path.join(uploadDir, key), { force: true });
  await prisma.cases.deleteMany({ where: { case_number: `TEST-FA-${RUN}` } });
  await prisma.users.deleteMany({ where: { username: { startsWith: `fa_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("signed link helper", () => {
  it("normalises paths and refuses anything that is not a plain file inside the folder", () => {
    expect(normalizeFileKey("/A1B2.PNG")).toBe("a1b2.png");
    expect(normalizeFileKey("findings/x.png")).toBe("findings/x.png");
    for (const bad of ["", "/", "../.env", "..%2f.env", "%2e%2e/.env", "a/../b.png", "a//b.png", ".env", "x/.hidden.png",
                       "x.png.", "x.png ", "x.png%00", "a\\b.png", "C:/x.png", "x.png::$DATA", "%252e%252e/x", "%E0%A4%A"])
      expect(normalizeFileKey(bad), bad).toBeNull();
  });

  it("accepts only an exact, unexpired signature", () => {
    const now = Date.now();
    const { exp, sig } = signFileKey("a.png", now);
    expect(verifyFileSignature("a.png", String(exp), sig, now)).toBe(true);
    expect(verifyFileSignature("b.png", String(exp), sig, now)).toBe(false);                   // another file
    expect(verifyFileSignature("a.png", String(exp + 1), sig, now)).toBe(false);               // exp changed
    expect(verifyFileSignature("a.png", String(exp), sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A"), now)).toBe(false);
    expect(verifyFileSignature("a.png", String(exp), sig, now + (FILE_LINK_TTL_SECONDS + 1) * 1000)).toBe(false); // expired
    expect(verifyFileSignature("a.png", [String(exp)], sig, now)).toBe(false);                 // ?exp=..&exp=..
    expect(verifyFileSignature("a.png", undefined, undefined, now)).toBe(false);
    const far = Math.floor(now / 1000) + 365 * 86400;                                          // made-up far future
    expect(verifyFileSignature("a.png", String(far), sig, now)).toBe(false);
  });

  it("signs only our own links", () => {
    expect(signFileLink("/media/x.png")).toMatch(/^\/media\/x\.png\?exp=\d+&sig=[\w-]{43}$/);
    expect(signFileLink(`${env.PUBLIC_BASE_URL}/uploads/f/x.png`)).toMatch(/\/uploads\/f\/x\.png\?exp=\d+&sig=/);
    expect(signFileLink("https://res.cloudinary.com/demo/x.png")).toBe("https://res.cloudinary.com/demo/x.png");
    expect(signFileLink(null)).toBeNull();
  });
});

describe("direct links with the guard on", () => {
  const both = (key: string) => [`/media/${key}`, `/uploads/${key}`];

  it("public files open without a signature, on /media and /uploads, whatever form the database stores", T, async () => {
    for (const name of ["cover", "scene", "photo", "evidence"])
      for (const p of both(files[name])) expect((await request(guarded).get(p)).status, `${name} ${p}`).toBe(200);
  });

  it("sensitive files are 404 without a signature: Part B, inside a device (new and older form), shared with a hidden row, unknown", T, async () => {
    for (const name of ["hiddenPost", "hiddenEvidence", "inDevice", "legacyInDevice", "shared", "unknown"])
      for (const p of both(files[name])) expect((await request(guarded).get(p)).status, `${name} ${p}`).toBe(404);
  });

  it("a wrong, expired, far-future, duplicated or other file's signature is 404; a valid one opens it on both paths", T, async () => {
    const key = files.hiddenEvidence;
    const other = files.inDevice;
    const old = Date.now() - (FILE_LINK_TTL_SECONDS + 60) * 1000;
    const { exp, sig } = signFileKey(key.toLowerCase());
    for (const q of [`exp=${exp}&sig=${"A".repeat(43)}`, signed(key, old), signed(other), `exp=${exp + 365 * 86400}&sig=${sig}`,
                     `exp=${exp}&exp=${exp}&sig=${sig}`, `exp=${exp}&sig=${sig}&sig=${sig}`, `sig=${sig}`])
      expect((await request(guarded).get(`/media/${key}?${q}`)).status, q).toBe(404);

    for (const p of both(key)) {
      const r = await request(guarded).get(`${p}?${signed(key)}`);
      expect(r.status, p).toBe(200);
      expect(r.headers["cache-control"]).toBe("private, no-store");
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
    }
  });

  it("other spellings of a sensitive file never open it without a signature", T, async () => {
    const key = files.hiddenEvidence;
    for (const p of [`/media/${key.toUpperCase()}`, `/media/${key}.`, `/media/./${key}`, `/media/x/../${key}`, `/media/%2e/${key}`,
                     `/media/${encodeURIComponent(key)}`, `/media/${key}%20`, `/media/${key}::$DATA`])
      expect((await request(guarded).get(p)).status, p).toBe(404);
  });

  it("paths that try to leave the folder are 404, never a file and never a 500", T, async () => {
    for (const p of ["/media/..%2f.env", "/media/%2e%2e/%2e%2e/.env", "/uploads/..%5c.env", "/media/..%252f.env", "/uploads/%00.png", "/media/"])
      expect((await request(guarded).get(p)).status, p).toBe(404);
  });

  it("a database error fails closed", T, async () => {
    clearFileAccessCache();
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("database down"));
    expect((await request(guarded).get(`/media/${files.evidence}`)).status).toBe(404);
    spy.mockRestore();
    clearFileAccessCache();
  });

  it("the default app (guard not mounted yet) is unchanged", T, async () => {
    expect((await request(plain).get(`/media/${files.evidence}`)).status).toBe(200);
  });
});

describe("links the API sends", () => {
  it("player A, who unlocked the hidden post, gets a signed link that opens", T, async () => {
    const r = await request(guarded).get(`/api/cases/${need("case")}/social`).set(auth("a"));
    expect(r.status).toBe(200);
    const link: string = r.body.posts.find((p: any) => p.post_id === String(need("post"))).image_url;
    expect(link).toMatch(/\?exp=\d+&sig=/);
    expect((await request(guarded).get(pathOf(link))).status).toBe(200);
    expect((await request(guarded).get(pathOf(link).split("?")[0])).status).toBe(404);   // without the signature
  });

  it("player B, who did not unlock it, never gets that file, and his own links still open", T, async () => {
    const bodies = await Promise.all(["file", "people", "statements", "social", `people/${need("p1")}`, `people/${need("p2")}`]
      .map((p) => request(guarded).get(`/api/cases/${need("case")}/${p}`).set(auth("b"))));
    const all = JSON.stringify(bodies.map((x) => x.body));
    expect(all).not.toContain(files.hiddenPost);
    expect(all).not.toContain(files.hiddenEvidence);
    const photo: string = bodies[1].body.people.find((p: any) => p.person_id === String(need("p1"))).photo_url;
    expect((await request(guarded).get(pathOf(photo))).status).toBe(200);
    const sharedPhoto: string = bodies[1].body.people.find((p: any) => p.person_id === String(need("p2"))).photo_url;
    expect((await request(guarded).get(pathOf(sharedPhoto))).status).toBe(200);              // shared with a hidden row: signed, so it opens
  });

  it("the admin media step gets signed links, so Part B images still preview", T, async () => {
    const r = await request(guarded).get(`/api/admin/cases/${need("case")}/media`).set(auth("admin"));
    expect(r.status).toBe(200);
    const slots = r.body.slots as { code: string | null; url: string | null }[];
    for (const code of ["P-02", "E-02", "E-04"]) {                                          // shared with a hidden row, Part B, inside a device
      const url = slots.find((s) => s.code === code)!.url!;
      expect(url, code).toMatch(/\?exp=\d+&sig=/);
      expect((await request(guarded).get(url)).status, code).toBe(200);
    }
    expect((await request(guarded).get(`/api/admin/cases/${need("case")}/media`).set(auth("a"))).status).toBe(403);
  });
});

/* Files inside a closed device, read through the API. These need the reviewed changes in
   Mayar's files (scene.service.ts inspectPoint records "open_container"; finding.service.ts
   loadDeviceFileForPlayer checks it), so they are pending until she reviews them. */
describe("files inside a closed device (pending: needs the changes in Mayar's files)", () => {
  it.todo("GET /api/documents/pages/:id/lines for a file in a device the player has not opened is 404");
  it.todo("saving a finding (device_file, file_area, text_selection) and enhance on such a file is 404");
  it.todo("after the player opens the device on the scene (POST /scenes/:id/inspect) its visible files open");
  it.todo("a hidden file inside an opened device stays closed until its own unlock rule fires");
  it.todo("player B does not get player A's opened device");
  it.todo("opening the same device twice records one open_container row and costs 0 points");
});
