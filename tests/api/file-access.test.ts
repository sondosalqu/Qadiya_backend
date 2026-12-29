import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import request from "supertest";

/* Access to files under /media and /uploads (both serve the uploads folder):
   sensitive files (Part B, inside a device, shared with a sensitive row, unknown) only with a
   signed link, public ones as before; links the API sends are signed only after its own checks.
   Runs on the Neon test branch; creates its own case and files and deletes them at the end.

   The guard is mounted with createApp({ protectFiles: true }); the default app is unchanged. */

// The crop of a selection is made by the AI service (Mayar's Python service), which the tests do not run:
// here it returns fixed bytes. Everything else (dedupe, locks, files, database) is the real code.
vi.mock("../../src/services/ai.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/ai.service.js")>()),
  cropImage: vi.fn(async () => ({ png: Buffer.from("crop bytes"), width: 10, height: 10 })),
}));

// signing on for this file only, before the app (and config/env.ts) is loaded
process.env.FILE_URL_SECRET = randomBytes(48).toString("base64url");
const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { publishFixtures, purgeTestCases } = await import("./fixtures.js");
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
const dev: Record<string, bigint> = {};
const copied: string[] = [];                      // files the API copied for findings (removed at the end)        // the "files inside a device" fixtures (created with the case: it is published once filled)
const tok: Record<string, string> = {};
const files: Record<string, string> = {};        // name → key (file name inside the uploads folder)
const need = (k: string) => {
  const v = ids[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);   // never an undefined filter
  return v;
};
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const progressOf = async (who: string) => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need("case"), user_id: need(who) } }, select: { progress_id: true },
})).progress_id;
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
            publish_status: "draft", cover_image_url: `/media/${newFile("cover")}` },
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
  // files inside a device (used by the last describe)
  dev.scene = (await prisma.crime_scenes.create({ data: { case_id: c, title: "Room", image_url: "/media/room.jpg" }, select: { scene_id: true } })).scene_id;
  // an open USB (left) and a locked laptop (right) on the scene
  dev.usb = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "digital", code: "E-20", title: "USB stick" }, select: { evidence_id: true } })).evidence_id;
  dev.usbClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-02", title: "USB stick", evidence_id: dev.usb }, select: { clue_id: true } })).clue_id;
  await prisma.image_regions.create({ data: { case_id: c, scene_id: dev.scene, region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: dev.usbClue, observed_details: "A USB stick. On the desk." } });
  dev.laptop = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "digital", code: "E-21", title: "Laptop" }, select: { evidence_id: true } })).evidence_id;
  dev.laptopClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-LAPTOP-02", title: "Laptop", evidence_id: dev.laptop }, select: { clue_id: true } })).clue_id;
  await prisma.image_regions.create({ data: { case_id: c, scene_id: dev.scene, region_type: "area", x: 0.6, y: 0.6, w: 0.2, h: 0.2, clue_id: dev.laptopClue, observed_details: "A laptop.", revealed_text: "Sesame42" } });

  const inside = async (code: string, title: string, clue: bigint, hidden = false) =>
    (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code, title, file_url: `/media/${files.inDevice}`, container_clue_id: clue, is_hidden_initially: hidden }, select: { evidence_id: true } })).evidence_id;
  dev.usbFile = await inside("E-22", "Photo on the USB", dev.usbClue);
  dev.usbHidden = await inside("E-23", "Deleted photo on the USB", dev.usbClue, true);
  dev.laptopFile = await inside("E-24", "Mail on the laptop", dev.laptopClue);
  dev.hiddenRule = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need("devClue"), unlock_evidence_id: dev.usbHidden }, select: { rule_id: true } })).rule_id;
  await publishFixtures(c);   // filled as a draft, then published (v4.9)
  for (const who of ["a", "b"]) expect((await request(guarded).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
  const pa = await prisma.case_progress.findUniqueOrThrow({ where: { case_id_user_id: { case_id: c, user_id: need("a") } }, select: { progress_id: true } });
  await prisma.progress_unlocks.create({ data: { progress_id: pa.progress_id, rule_id: need("rule") } });
  clearFileAccessCache();
}, 180_000);

afterAll(async () => {
  for (const key of Object.values(files)) rmSync(path.join(uploadDir, key), { force: true });
  for (const stored of copied) {                    // "findings/<uuid>.png" under the uploads folder
    rmSync(path.join(uploadDir, stored.replace(/^\/?(uploads\/|media\/)?/, "")), { force: true });
    rmSync(path.resolve("uploads", stored.replace(/^\/?(uploads\/|media\/)?/, "")), { force: true });
  }
  await purgeTestCases({ numbers: [`TEST-FA-${RUN}`] });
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
    const flip = (c: string) => (c === "A" ? "B" : "A");
    for (const i of [0, 21, 41])                                                               // a meaningful character changed
      expect(verifyFileSignature("a.png", String(exp), sig.slice(0, i) + flip(sig[i]) + sig.slice(i + 1), now), `char ${i}`).toBe(false);
    expect(verifyFileSignature("a.png", String(exp), sig, now + (FILE_LINK_TTL_SECONDS + 1) * 1000)).toBe(false); // expired
    expect(verifyFileSignature("a.png", [String(exp)], sig, now)).toBe(false);                 // ?exp=..&exp=..
    expect(verifyFileSignature("a.png", undefined, undefined, now)).toBe(false);
    const far = Math.floor(now / 1000) + 365 * 86400;                                          // made-up far future
    expect(verifyFileSignature("a.png", String(far), sig, now)).toBe(false);
  });

  it("every signature the API makes is accepted; only its 3 non-canonical spellings (unused bits of the last character) are refused", () => {
    const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const seen = new Map<string, { key: string; exp: number; sig: string; now: number }>();
    const base = Date.now();
    for (let i = 0; i < 5000 && seen.size < 16; i++) {                       // the canonical last character has 16 possible values
      const now = base + i * 1000, key = `f/${i}.png`;
      const { exp, sig } = signFileKey(key, now);
      seen.set(sig.at(-1)!, { key, exp, sig, now });
    }
    expect(seen.size).toBe(16);
    for (const { key, exp, sig, now } of seen.values()) {
      expect(verifyFileSignature(key, String(exp), sig, now), sig).toBe(true);
      const at = B64.indexOf(sig.at(-1)!);
      expect(at % 4, sig).toBe(0);
      for (const d of [1, 2, 3])                                             // same decoded bytes, other spelling
        expect(verifyFileSignature(key, String(exp), sig.slice(0, -1) + B64[at + d], now), `${sig} +${d}`).toBe(false);
    }
    // a whole link as the API sends it, read back as the middleware reads it
    const link = signFileLink("/media/Find/X.PNG")!;
    const q = new URL(link, "http://x").searchParams;
    expect(verifyFileSignature(normalizeFileKey("Find/X.PNG")!, q.get("exp"), q.get("sig"))).toBe(true);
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

  it("the app as src/server.ts builds it (key set → guard on) refuses unsigned sensitive files and serves public ones", T, async () => {
    const { fileSigningEnabled } = await import("../../src/utils/signedFiles.js");
    const asServer = createApp({ protectFiles: fileSigningEnabled() });
    clearFileAccessCache();
    for (const name of ["hiddenEvidence", "inDevice", "hiddenPost", "unknown"]) {
      expect((await request(asServer).get(`/media/${files[name]}`)).status, name).toBe(404);
      expect((await request(asServer).get(`/uploads/${files[name]}`)).status, name).toBe(404);
    }
    expect((await request(asServer).get(`/media/${files.cover}`)).status).toBe(200);
    expect((await request(asServer).get(`/media/${files.inDevice}?${signed(files.inDevice)}`)).status).toBe(200);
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

/* Files inside a device, read through the API (Mayar's open_container record: scene.service inspectPoint /
   unlockDevice record it, finding.service loadDeviceFileForPlayer requires it for THIS player). */
describe("files inside a device", () => {
  const need2 = (k: string) => {
    const v = dev[k];
    if (typeof v !== "bigint") throw new Error(`device fixture ${k} was not created`);
    return v;
  };
  const inspect = (who: string, x: number, y: number) =>
    request(guarded).post(`/api/scenes/${need2("scene")}/inspect`).set(auth(who)).send({ x, y, tolerance: 0 });
  const saveFile = (who: string, k: string) =>
    request(guarded).post("/api/findings").set(auth(who)).send({ kind: "device_file", evidence_id: String(need2(k)) });
  const opened = async (who: string, clueKey: string) => prisma.progress_activity.findMany({
    where: { progress_id: await progressOf(who), idempotency_key: `open_container:${need2(clueKey)}` },
    select: { points_delta: true, action_type: true },
  });
  let fileLink: (evidenceId: bigint, userId: bigint) => string | null;

  beforeAll(async () => {
    const { signedFileUrl } = await import("../../src/services/file-access.service.js");
    fileLink = (evidenceId, userId) => signedFileUrl(`/media/${files.inDevice}`, evidenceId, userId);
  }, 120_000);

  it("a file in a device the player has not opened is 404 everywhere (finding, page lines, signed /api/files link)", T, async () => {
    expect((await saveFile("a", "usbFile")).status).toBe(404);
    expect((await request(guarded).get(`/api/documents/pages/${need2("usbFile")}/lines`).set(auth("a"))).status).toBe(404);
    const link = fileLink(need2("usbFile"), need("a"))!;
    expect((await request(guarded).get(pathOf(link))).status).toBe(404);              // a valid signature does not open a closed device
    expect(await opened("a", "usbClue")).toHaveLength(0);
  });

  it("after the player opens the device on the scene, its visible files open (finding and signed link)", T, async () => {
    const r = await inspect("a", 0.2, 0.2);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ type: "device", device: { locked: false } });
    const names = r.body.device.files.map((f: any) => f.name);
    expect(names).toContain("Photo on the USB");
    expect(names).not.toContain("Deleted photo on the USB");                           // hidden: not listed
    const link = r.body.device.files.find((f: any) => f.name === "Photo on the USB").file_url;
    expect(link).toMatch(/\/api\/files\/\d+\?/);
    expect((await request(guarded).get(pathOf(link))).status).toBe(200);
  });

  it("a hidden file inside an opened device stays closed until its own unlock rule fires", T, async () => {
    expect((await saveFile("a", "usbHidden")).status).toBe(404);
    expect((await request(guarded).get(pathOf(fileLink(need2("usbHidden"), need("a"))!))).status).toBe(404);
    await prisma.progress_unlocks.create({ data: { progress_id: await progressOf("a"), rule_id: need2("hiddenRule") } });
    expect((await request(guarded).get(pathOf(fileLink(need2("usbHidden"), need("a"))!))).status).toBe(200);
  });

  it("player B does not get player A's opened device", T, async () => {
    expect((await saveFile("b", "usbFile")).status).toBe(404);
    expect((await request(guarded).get(pathOf(fileLink(need2("usbFile"), need("b"))!))).status).toBe(404);
    // A's link (signed for A) does not become B's either: it is bound to A
    expect(await opened("b", "usbClue")).toHaveLength(0);
  });

  // Mayar's fix bd8ccb7: saveDeviceFile reads the finding's file through evidence_items, and saving again
  // returns the same finding (already_saved). The saved file is a copy, owned by the player's finding.
  it("after opening, a device file is saved as ONE finding of player A only, usable in Notebook, Timeline and Board", T, async () => {
    expect((await inspect("a", 0.2, 0.2)).status).toBe(200);                         // the USB is open for A
    const first = await saveFile("a", "usbFile");
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ title: "Photo on the USB", already_saved: false });
    expect(first.body.display_code).toMatch(/^F-\d{3}$/);
    const findingId: string = first.body.finding_id;
    const row = await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: BigInt(findingId) } });
    copied.push(row.file_url!);
    expect(row).toMatchObject({ origin_type: "investigator", progress_id: await progressOf("a"), case_id: need("case") });
    expect(row.file_url).not.toBe(`/media/${files.inDevice}`);                        // its own copy, not the police file

    const again = await saveFile("a", "usbFile");
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ finding_id: findingId, display_code: first.body.display_code, already_saved: true });
    expect(await prisma.findings.count({ where: { progress_id: await progressOf("a"), src_evidence_id: need2("usbFile") } })).toBe(1);

    // the signed link opens the copy (same bytes); the bare file without a signature does not
    for (const link of [first.body.image_url, again.body.image_url]) {
      const got = await request(guarded).get(pathOf(link)).buffer(true).parse((res, cb) => {
        const parts: Buffer[] = []; res.on("data", (c: Buffer) => parts.push(c)); res.on("end", () => cb(null, Buffer.concat(parts)));
      });
      expect(got.status).toBe(200);
      expect((got.body as Buffer).toString()).toBe(`file inDevice ${RUN}`);
    }
    expect((await request(guarded).get(pathOf(first.body.image_url).split("?")[0])).status).toBe(404);

    // Evidence: exactly one finding for A; nothing of it for B
    const evA = await request(guarded).get(`/api/cases/${need("case")}/evidence`).set(auth("a"));
    expect(evA.status).toBe(200);
    const mine = evA.body.findings.filter((f: any) => f.from?.evidence_id === String(need2("usbFile")));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ evidence_id: findingId, title: "Photo on the USB", display_code: first.body.display_code });
    expect((await request(guarded).get(pathOf(mine[0].file_url))).status).toBe(200);
    const evB = await request(guarded).get(`/api/cases/${need("case")}/evidence`).set(auth("b"));
    expect(JSON.stringify(evB.body)).not.toContain(findingId);
    expect(JSON.stringify(evB.body)).not.toContain(row.file_url!.replace(/^.*\//, ""));

    // usable in A's Notebook, Timeline and Board; refused (404) for B
    const base = `/api/cases/${need("case")}`;
    const ref = { kind: "evidence", ref_id: findingId };
    const note = await request(guarded).post(`${base}/notes`).set(auth("a")).send({ category: "observation", title: "USB photo", attachments: [ref] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const event = await request(guarded).post(`${base}/timeline`).set(auth("a")).send({ source: ref, event_time: "2026-10-14T20:00:00Z", title: "Photo taken" });
    expect(event.status, JSON.stringify(event.body)).toBe(201);
    const node = await request(guarded).post(`${base}/board/nodes`).set(auth("a")).send(ref);
    expect(node.status, JSON.stringify(node.body)).toBe(201);
    expect((await request(guarded).post(`${base}/notes`).set(auth("b")).send({ category: "observation", title: "x", attachments: [ref] })).status).toBe(404);
    expect((await request(guarded).post(`${base}/timeline`).set(auth("b")).send({ source: ref, event_time: "2026-10-14T20:00:00Z", title: "x" })).status).toBe(404);
    expect((await request(guarded).post(`${base}/board/nodes`).set(auth("b")).send(ref)).status).toBe(404);
  });

  /* Mayar's 33afe02: createFinding locks the player's case_progress row and checks again inside the
     transaction, so the same thing saved twice (one after the other or at the same moment) is ONE finding;
     a request that lost the race removes the files it made. */
  describe("saving the same thing twice", () => {
    const area = (who: string, k: string, box: { x: number; y: number; w: number; h: number }) =>
      request(guarded).post("/api/findings").set(auth(who)).send({ kind: "file_area", evidence_id: String(need2(k)), ...box });
    const state = async () => prisma.case_progress.findUniqueOrThrow({ where: { progress_id: await progressOf("a") }, select: { finding_seq: true, points_remaining: true } });
    const savedRows = async () => prisma.progress_activity.count({ where: { progress_id: await progressOf("a"), action_type: "save_finding" } });
    const findingFiles = () => {
      const dirs = [...new Set([path.join(uploadDir, "findings"), path.resolve("uploads", "findings")])];
      return new Set(dirs.flatMap((d) => (existsSync(d) ? readdirSync(d).map((f) => `findings/${f}`) : [])));
    };
    const fileOf = async (findingId: string) => (await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: BigInt(findingId) } })).file_url!;
    const added = (before: Set<string>) => [...findingFiles()].filter((f) => !before.has(f)).sort();
    const bare = (stored: string) => stored.replace(/^\/?(uploads\/|media\/)?/, "");

    it("the same selection saved again is already_saved: same finding, finding_seq and points unchanged", T, async () => {
      const first = await area("a", "usbFile", { x: 0.1, y: 0.1, w: 0.3, h: 0.3 });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body).toMatchObject({ title: "Selection · Photo on the USB", already_saved: false });
      copied.push(await fileOf(first.body.finding_id));
      const s1 = await state();
      const rows1 = await savedRows();
      const files1 = findingFiles();

      const again = await area("a", "usbFile", { x: 0.11, y: 0.1, w: 0.3, h: 0.3 });   // the same selection (overlap >= 0.8)
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ finding_id: first.body.finding_id, display_code: first.body.display_code, already_saved: true });
      expect(await state()).toEqual(s1);                                                   // finding_seq and points unchanged
      expect(await savedRows()).toBe(rows1);                                               // nothing written to the ledger
      expect(added(files1)).toEqual([]);                                                   // no crop left behind
    });

    it("three requests at the same moment for the same selection make ONE finding; the losers' crops are removed", T, async () => {
      const box = { x: 0.5, y: 0.5, w: 0.3, h: 0.3 };
      const s0 = await state();
      const rows0 = await savedRows();
      const files0 = findingFiles();
      const replies = await Promise.all([area("a", "usbFile", box), area("a", "usbFile", box), area("a", "usbFile", box)]);
      for (const r of replies) expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
      expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
      expect(new Set(replies.map((r) => r.body.finding_id)).size).toBe(1);
      const kept = await fileOf(replies[0].body.finding_id);
      copied.push(kept);
      const sameBox = await prisma.findings.count({ where: { progress_id: await progressOf("a"), src_evidence_id: need2("usbFile"), sel_x: 0.5, sel_y: 0.5 } });
      expect(sameBox).toBe(1);
      const s1 = await state();
      expect(s1.finding_seq).toBe(s0.finding_seq + 1);                                    // one new finding, one number
      expect(s1.points_remaining).toBe(s0.points_remaining);                               // saving costs nothing, three times neither
      expect(await savedRows()).toBe(rows0 + 1);
      expect(added(files0)).toEqual([bare(kept)]);                                         // only the kept crop is on disk
    });

    it("a device file saved by two requests at the same moment: one finding, and the extra copy is removed", T, async () => {
      // the hidden USB file was unlocked for A above; its copy is made before the lock, so both requests may copy
      const files0 = findingFiles();
      const save = () => request(guarded).post("/api/findings").set(auth("a")).send({ kind: "device_file", evidence_id: String(need2("usbHidden")) });
      const replies = await Promise.all([save(), save()]);
      expect(replies.map((r) => r.status).sort(), JSON.stringify(replies.map((r) => r.body))).toEqual([200, 201]);
      expect(replies[0].body.finding_id).toBe(replies[1].body.finding_id);
      const kept = await fileOf(replies[0].body.finding_id);
      copied.push(kept);
      expect(added(files0)).toEqual([bare(kept)]);
    });

    it("a really different selection is a new finding; its signed link opens, the bare file does not", T, async () => {
      const r = await area("a", "usbFile", { x: 0.05, y: 0.6, w: 0.2, h: 0.2 });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.already_saved).toBe(false);
      copied.push(await fileOf(r.body.finding_id));
      const all = await prisma.findings.findMany({ where: { progress_id: await progressOf("a") }, select: { evidence_id: true, display_code: true } });
      expect(all.filter((f) => String(f.evidence_id) === r.body.finding_id)).toHaveLength(1);
      expect(new Set(all.map((f) => f.display_code)).size).toBe(all.length);               // every finding its own number
      const got = await request(guarded).get(pathOf(r.body.image_url));
      expect(got.status).toBe(200);
      expect((await request(guarded).get(pathOf(r.body.image_url).split("?")[0])).status).toBe(404);
    });

    it("saving while the same player writes notes, timeline and board at the same moment: all succeed, no deadlock", T, async () => {
      const base = `/api/cases/${need("case")}`;
      const findings = await prisma.findings.findMany({ where: { progress_id: await progressOf("a"), src_evidence_id: need2("usbFile") }, select: { evidence_id: true } });
      const onBoard = new Set((await prisma.board_nodes.findMany({ where: { progress_id: await progressOf("a") }, select: { evidence_id: true } })).map((n) => String(n.evidence_id)));
      const free = findings.find((f) => !onBoard.has(String(f.evidence_id)))!;
      const ref = (id: bigint) => ({ kind: "evidence", ref_id: String(id) });
      const s0 = await state();
      const started = Date.now();
      const replies = await Promise.all([
        area("a", "usbFile", { x: 0.3, y: 0.05, w: 0.2, h: 0.2 }),
        request(guarded).post(`${base}/notes`).set(auth("a")).send({ category: "question", title: "Same moment", attachments: [ref(findings[0].evidence_id)] }),
        request(guarded).post(`${base}/timeline`).set(auth("a")).send({ source: ref(findings[0].evidence_id), event_time: "2026-10-14T21:00:00Z", title: "Same moment" }),
        request(guarded).post(`${base}/board/nodes`).set(auth("a")).send(ref(free.evidence_id)),
        area("a", "usbFile", { x: 0.3, y: 0.05, w: 0.2, h: 0.2 }),
      ]);
      for (const r of replies) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      expect(replies[0].body.finding_id).toBe(replies[4].body.finding_id);
      expect([replies[0].status, replies[4].status].sort()).toEqual([200, 201]);
      copied.push(await fileOf(replies[0].body.finding_id));
      expect(Date.now() - started).toBeLessThan(30_000);                                   // nothing waited for a lock timeout
      expect((await state()).points_remaining).toBe(s0.points_remaining);
    });

    it("player B sees none of A's findings and cannot save from A's opened device", T, async () => {
      const mine = await prisma.findings.findMany({ where: { progress_id: await progressOf("a") }, select: { evidence_id: true } });
      expect(mine.length).toBeGreaterThanOrEqual(5);
      const evB = JSON.stringify((await request(guarded).get(`/api/cases/${need("case")}/evidence`).set(auth("b"))).body);
      for (const f of mine) expect(evB).not.toContain(`"${f.evidence_id}"`);
      expect((await area("b", "usbFile", { x: 0.1, y: 0.1, w: 0.3, h: 0.3 })).status).toBe(404);
      const board = await request(guarded).post(`/api/cases/${need("case")}/board/nodes`).set(auth("b")).send({ kind: "evidence", ref_id: String(mine[0].evidence_id) });
      expect(board.status).toBe(404);
    });
  });

  it("opening the same device twice records one open_container row that costs 0 points", T, async () => {
    const before = (await prisma.case_progress.findUniqueOrThrow({ where: { progress_id: await progressOf("a") }, select: { points_remaining: true } })).points_remaining;
    expect((await inspect("a", 0.2, 0.2)).status).toBe(200);
    const rows = await opened("a", "usbClue");
    expect(rows).toEqual([{ points_delta: 0, action_type: "open_container" }]);
    const after = (await prisma.case_progress.findUniqueOrThrow({ where: { progress_id: await progressOf("a") }, select: { points_remaining: true } })).points_remaining;
    expect(after).toBe(before);
  });

  it("a locked device records nothing until the right password; a wrong one records nothing either", T, async () => {
    const r = await inspect("a", 0.7, 0.7);
    expect(r.body).toMatchObject({ type: "device", device: { locked: true, files: [] } });
    expect(await opened("a", "laptopClue")).toHaveLength(0);
    expect((await saveFile("a", "laptopFile")).status).toBe(404);
    const unlock = (password: string) => request(guarded).post(`/api/scenes/${need2("scene")}/devices/${need2("laptopClue")}/unlock`).set(auth("a")).send({ password });
    expect((await unlock("wrong")).status).toBe(422);
    expect(await opened("a", "laptopClue")).toHaveLength(0);
    expect((await unlock("sesame42")).status).toBe(200);                               // not case sensitive (Mayar's rule)
    expect(await opened("a", "laptopClue")).toHaveLength(1);
    expect((await request(guarded).get(pathOf(fileLink(need2("laptopFile"), need("a"))!))).status).toBe(200);
    expect((await request(guarded).get(pathOf(fileLink(need2("laptopFile"), need("b"))!))).status).toBe(404);
    expect(await opened("b", "laptopClue")).toHaveLength(0);
  });
});
