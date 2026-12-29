import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import request from "supertest";
import sharp from "sharp";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";
import { signOriginal } from "../../src/services/import-original.service.js";
import { signToken } from "../../src/utils/jwt.js";
import { extractCase } from "../../src/importer/extract.js";
import { storage, uploadDir } from "../../src/services/storage.service.js";

/* The media step of a draft case, against the real database and the uploads folder.
   Everything this file writes (a temporary admin, a TEST-MED-… case and its files) is deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };

let userId: bigint;
let admin: string;
let player: string;
let caseId: string;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const fileOf = (url: string) => path.join(uploadDir, url.replace(/^\/media\//, ""));

// a real 3000×1500 JPEG with EXIF (to check the resize and that the EXIF is dropped)
let bigJpeg: Buffer;
// the smallest file that looks like an MP4 ("....ftyp")
const tinyMp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);

async function slots() {
  const r = await request(app).get(`/api/admin/cases/${caseId}/media`).set(auth(admin));
  return r.body.slots as { target: string; id: string; code: string | null; expected: string | null; url: string | null; thumbnail_url: string | null; required: boolean }[];
}

beforeAll(async () => {
  bigJpeg = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 120, g: 90, b: 60 } } })
    .jpeg().withExif({ IFD0: { Copyright: "secret-location" } }).toBuffer();

  const u = await prisma.users.create({
    data: { full_name: "Media Test", username: `med_test_${RUN.toLowerCase()}`, email: `med_test_${RUN.toLowerCase()}@test.local`,
            password_hash: "not-a-real-hash", role: "admin" },
    select: { user_id: true },
  });
  userId = u.user_id;
  admin = signToken({ sub: String(userId), role: "admin" });
  player = signToken({ sub: String(userId), role: "investigator" });

  // QD-001 has scenes, image/video evidence and posts
  const x = await extractCase(readFileSync("tests/importer/fixtures/QD-001_Police_Case_File.docx"));
  const extraction = { ...x, case: { ...x.case, case_number: `TEST-MED-${RUN}` } };
  const r = await commitConfirmed(app, admin, signOriginal(x, userId), extraction);
  expect(r.status).toBe(201);
  caseId = r.body.caseId;
}, 120_000);

afterAll(async () => {
  if (caseId) {
    const left = (await prisma.cases.count({ where: { case_id: BigInt(caseId) } })) > 0;
    if (left) await request(app).delete(`/api/admin/cases/${caseId}`).set(auth(admin));      // also removes its files
    await purgeTestCases({ numbers: [`TEST-MED-${RUN}`] });
  }
  await purgeTestCases({ numbers: [`TEST-MED-P-${RUN}`] });
  if (userId) await prisma.users.delete({ where: { user_id: userId } });
}, 60_000);

describe("media slots", () => {
  it("lists every slot with its expected name, derived from the codes", T, async () => {
    const s = await slots();
    const names = s.map((x) => x.expected);
    expect(names).toContain("cover.jpg");
    expect(names).toContain("P-02.jpg");
    expect(names).toContain("scene_main_hall.jpg");
    expect(names).toContain("E-09.jpg");
    expect(names).toContain("E-13.mp4");
    expect(names).toContain("post_01.jpg");
    expect(s.find((x) => x.expected === "scene_main_hall.jpg")!.required).toBe(true);
    expect(s.find((x) => x.expected === "E-09.jpg")!.required).toBe(true);
    expect(s.every((x) => x.url === null)).toBe(true);
  });
});

describe("PUT one slot", () => {
  it("a real image is resized to 2000px, its EXIF is removed, and it is stored under a random name", T, async () => {
    const scene = (await slots()).find((x) => x.expected === "scene_main_hall.jpg")!;
    const r = await request(app).put(`/api/admin/cases/${caseId}/media/scene/${scene.id}`).set(auth(admin)).attach("file", bigJpeg, "scene_main_hall.jpg");
    expect(r.status).toBe(200);
    expect(r.body.url).toMatch(/^\/media\/[0-9a-f-]{36}\.jpg$/);              // never "scene_main_hall.jpg"

    const meta = await sharp(readFileSync(fileOf(r.body.url))).metadata();
    expect([meta.width, meta.height]).toEqual([2000, 1000]);
    expect(meta.exif).toBeUndefined();

    const row = await prisma.crime_scenes.findUniqueOrThrow({ where: { scene_id: BigInt(scene.id) } });
    expect([row.image_url, row.image_width, row.image_height]).toEqual([r.body.url, 2000, 1000]);

    const served = await request(app).get(r.body.url);
    expect(served.status).toBe(200);
    expect(served.headers["content-type"]).toBe("image/jpeg");
    expect(served.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });

  it("evidence gets a 400px thumbnail too", T, async () => {
    const e = (await slots()).find((x) => x.expected === "E-09.jpg")!;
    const r = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(admin)).attach("file", bigJpeg, "E-09.jpg");
    expect(r.status).toBe(200);
    expect(r.body.thumbnail_url).toMatch(/^\/media\/[0-9a-f-]{36}\.jpg$/);
    const thumb = await sharp(readFileSync(fileOf(r.body.thumbnail_url))).metadata();
    expect(Math.max(thumb.width!, thumb.height!)).toBe(400);
  });

  it("a file that is not an image is refused even with a .jpg name, and nothing changes", T, async () => {
    const e = (await slots()).find((x) => x.expected === "E-10.jpg")!;
    const r = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(admin))
      .attach("file", Buffer.from("this is only text, not a picture"), { filename: "E-10.jpg", contentType: "image/jpeg" });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("NOT_AN_IMAGE");
    expect((await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: BigInt(e.id) } })).file_url).toBeNull();
  });

  it("a video slot refuses an image, and accepts an MP4", T, async () => {
    const v = (await slots()).find((x) => x.expected === "E-13.mp4")!;
    const wrong = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${v.id}`).set(auth(admin)).attach("file", bigJpeg, "E-13.jpg");
    expect(wrong.status).toBe(422);
    const ok = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${v.id}`).set(auth(admin))
      .attach("file", tinyMp4, { filename: "E-13.mp4", contentType: "video/mp4" });
    expect(ok.status).toBe(200);
    expect(ok.body.url).toMatch(/^\/media\/[0-9a-f-]{36}\.mp4$/);
  });
});

describe("bulk upload", () => {
  it("matches files to slots by their names", T, async () => {
    const r = await request(app).post(`/api/admin/cases/${caseId}/media/bulk`).set(auth(admin))
      .attach("files", bigJpeg, "cover.jpg")
      .attach("files", bigJpeg, "P-02.jpg")
      .attach("files", bigJpeg, "scene_workshop.jpg")
      .attach("files", bigJpeg, "E-12.jpg")
      .attach("files", bigJpeg, "post_01.jpg")
      .attach("files", bigJpeg, "post_laila_haddad.jpg")          // the older name, after the post's author
      .attach("files", bigJpeg, "holiday.jpg")
      .attach("files", Buffer.from("not an image"), { filename: "E-21.jpg", contentType: "image/jpeg" });
    expect(r.status).toBe(200);
    expect(r.body.matched.map((m: any) => m.file).sort()).toEqual(
      ["P-02.jpg", "cover.jpg", "E-12.jpg", "post_01.jpg", "post_laila_haddad.jpg", "scene_workshop.jpg"].sort());
    expect(r.body.unmatched).toEqual(["holiday.jpg"]);
    expect(r.body.failed).toEqual([expect.objectContaining({ file: "E-21.jpg" })]);

    const s = await slots();
    for (const name of ["cover.jpg", "P-02.jpg", "scene_workshop.jpg", "E-12.jpg", "post_01.jpg", "post_02.jpg"])
      expect(s.find((x) => x.expected === name)!.url, name).toMatch(/^\/media\//);
    expect(s.find((x) => x.expected === "E-21.jpg")!.url).toBeNull();
  });
});

describe("limits and failures", () => {
  it("more than 60 files in one bulk upload → 400 with a clear message", T, async () => {
    let req = request(app).post(`/api/admin/cases/${caseId}/media/bulk`).set(auth(admin));
    for (let i = 1; i <= 61; i++) req = req.attach("files", Buffer.from("x"), `extra_${i}.jpg`);
    const r = await req;
    expect(r.status).toBe(400);
    expect(r.body.error).toEqual({ code: "TOO_MANY_FILES", message: "Too many files: upload at most 60 files at once" });
  });

  it("if the database update fails after the file is saved, the file is removed (nothing orphaned in uploads/)", T, async () => {
    // Only the files of THIS request are checked (other test files upload to the same folder at the same
    // time): every storage.save of the request goes through the spy, which records the key it wrote.
    const e = (await slots()).find((x) => x.expected === "E-10.jpg")!;
    const realSave = storage.save.bind(storage);
    const written: string[] = [];
    const onDisk: boolean[] = [];
    const save = vi.spyOn(storage, "save").mockImplementation(async (buffer, mime) => {   // really written
      const saved = await realSave(buffer, mime);
      written.push(saved.key);
      onDisk.push(existsSync(path.join(uploadDir, saved.key)));
      return saved;
    });
    // the write runs in withDraftCase's transaction (under the case lock): that transaction fails
    const tx = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("database is down"));
    let txCalls = 0;
    try {
      const r = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(admin)).attach("file", bigJpeg, "E-10.jpg");
      expect(r.status).toBe(500);
      txCalls = tx.mock.calls.length;                                              // read before restore (it clears the record)
    } finally {
      tx.mockRestore();
      save.mockRestore();
    }
    expect(txCalls).toBe(1);
    expect(written).toHaveLength(2);                                               // the image and its thumbnail …
    expect(onDisk).toEqual([true, true]);                                          // … were really on disk …
    for (const key of written) expect(existsSync(path.join(uploadDir, key)), key).toBe(false);   // … and are gone now
    expect((await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: BigInt(e.id) } })).file_url).toBeNull();
  });

  it("if saving the thumbnail fails after the main image was saved, the main image is removed too", T, async () => {
    // Only the files of THIS request are checked (other test files upload to the same folder at the same
    // time): every storage.save of the request goes through the spy, which records the key it wrote.
    const e = (await slots()).find((x) => x.expected === "E-10.jpg")!;
    const realSave = storage.save.bind(storage);
    const written: string[] = [];
    let mainWasOnDisk = false;
    const spy = vi.spyOn(storage, "save")
      .mockImplementationOnce(async (buffer, mime) => {                            // the main image: really written
        const saved = await realSave(buffer, mime);
        written.push(saved.key);
        mainWasOnDisk = existsSync(path.join(uploadDir, saved.key));
        return saved;
      })
      .mockImplementationOnce(() => Promise.reject(new Error("disk is full")));    // the thumbnail: fails, writes nothing
    let calls = 0;
    try {
      const r = await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(admin)).attach("file", bigJpeg, "E-10.jpg");
      expect(r.status).toBe(500);
      calls = spy.mock.calls.length;                                               // read before restore (it clears the record)
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);                                                         // main image, then the thumbnail: nothing else was stored
    expect(written).toHaveLength(1);
    expect(mainWasOnDisk).toBe(true);                                              // the main image really existed on disk …
    for (const key of written) expect(existsSync(path.join(uploadDir, key)), key).toBe(false);   // … and is gone now
    expect((await prisma.evidence_items.findUniqueOrThrow({ where: { evidence_id: BigInt(e.id) } })).file_url).toBeNull();
  });
});

describe("replace and remove", () => {
  it("a replaced file is deleted from the disk; DELETE empties the slot and deletes the file", T, async () => {
    const cover = (await slots()).find((x) => x.target === "cover")!;
    const old = cover.url!;
    expect(existsSync(fileOf(old))).toBe(true);

    const r = await request(app).put(`/api/admin/cases/${caseId}/media/cover/${caseId}`).set(auth(admin)).attach("file", bigJpeg, "cover.jpg");
    expect(r.status).toBe(200);
    expect(existsSync(fileOf(old))).toBe(false);

    const d = await request(app).delete(`/api/admin/cases/${caseId}/media/cover/${caseId}`).set(auth(admin));
    expect(d.status).toBe(204);
    expect(existsSync(fileOf(r.body.url))).toBe(false);
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: BigInt(caseId) } })).cover_image_url).toBeNull();
  });
});

describe("rules", () => {
  it("publish lists image / video evidence that has no file", T, async () => {
    const r = await request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth(admin));
    expect(r.status).toBe(422);
    expect(r.body.problems).toContain("evidence E-21 " + (await prisma.evidence_items.findFirstOrThrow({ where: { case_id: BigInt(caseId), code: "E-21" } })).title + " has no image");
    expect(r.body.problems.some((p: string) => p.startsWith("evidence E-09"))).toBe(false);     // it has its file
  });

  it("players cannot use the media endpoints", T, async () => {
    const e = (await slots()).find((x) => x.expected === "E-10.jpg")!;
    expect((await request(app).get(`/api/admin/cases/${caseId}/media`).set(auth(player))).status).toBe(403);
    expect((await request(app).put(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(player)).attach("file", bigJpeg, "E-10.jpg")).status).toBe(403);
    expect((await request(app).post(`/api/admin/cases/${caseId}/media/bulk`).set(auth(player)).attach("files", bigJpeg, "E-10.jpg")).status).toBe(403);
    expect((await request(app).delete(`/api/admin/cases/${caseId}/media/evidence/${e.id}`).set(auth(player))).status).toBe(403);
  });

  it("media can only change while the case is a draft (and a refused upload leaves no file behind)", T, async () => {
    // a published case of its own: a published case never goes back to draft (v4.9)
    const pub = (await prisma.cases.create({
      data: { case_number: `TEST-MED-P-${RUN}`, title: "Published", case_type: "theft", created_by: userId! }, select: { case_id: true },
    })).case_id;
    await publishFixtures(pub);
    const save = vi.spyOn(storage, "save");
    for (const r of [
      await request(app).put(`/api/admin/cases/${pub}/media/cover/${pub}`).set(auth(admin)).attach("file", bigJpeg, "cover.jpg"),
      await request(app).post(`/api/admin/cases/${pub}/media/bulk`).set(auth(admin)).attach("files", bigJpeg, "cover.jpg"),
      await request(app).delete(`/api/admin/cases/${pub}/media/cover/${pub}`).set(auth(admin)),
    ]) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("NOT_A_DRAFT");
    }
    expect(save.mock.calls.length).toBe(0);                                  // refused before processing
    save.mockRestore();
  });

  it("deleting the draft also deletes its files", T, async () => {
    const files = (await slots()).flatMap((s) => [s.url, s.thumbnail_url]).filter((u): u is string => !!u);
    expect(files.length).toBeGreaterThan(0);
    expect((await request(app).delete(`/api/admin/cases/${caseId}`).set(auth(admin))).status).toBe(204);
    for (const f of files) expect(existsSync(fileOf(f)), f).toBe(false);
  });
});
