import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import request from "supertest";

/* Files WITHOUT FILE_URL_SECRET (development only: production refuses to start, see tests/unit/env-*.test.ts).
   Signed links are off, so only Mayar's narrow fallback (middleware/protectFiles.ts) guards /uploads and /media:
   a file inside a device with a name that can be guessed (a seed name) is 404; everything else is served.
   These tests pin that behaviour (her files are not changed) and show why production needs the key.
   /api/files (her signed link for device files, signed with JWT_SECRET) refuses a missing or forged signature
   whether the key is set or not. Neon test branch only; its own TEST-FU- case and files, removed at the end. */

process.env.FILE_URL_SECRET = "";            // signing off for this file, before config/env.ts is loaded
const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { purgeTestCases } = await import("./fixtures.js");
const { fileSigningEnabled } = await import("../../src/utils/signedFiles.js");

const app = createApp({ protectFiles: fileSigningEnabled() });   // exactly what src/server.ts builds
const RUN = Math.random().toString(36).slice(2, 8).toLowerCase();
const T = { timeout: 90_000 };
const UP = path.resolve("uploads");
const SEED_DIR = `test-fu-${RUN}`;
const ids: Record<string, bigint> = {};
const keys: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const file = (name: string, key: string) => {
  mkdirSync(path.dirname(path.join(UP, key)), { recursive: true });
  writeFileSync(path.join(UP, key), Buffer.from(`fu ${name} ${RUN}`));
  keys[name] = key;
  return key;
};

beforeAll(async () => {
  const name = `fu_${RUN}_admin`;
  ids.admin = (await prisma.users.create({
    data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() },
    select: { user_id: true },
  })).user_id;
  ids.case = (await prisma.cases.create({
    data: { case_number: `TEST-FU-${RUN}`, title: "Files without the key", case_type: "theft", created_by: need("admin"),
            cover_image_url: `/media/${file("cover", `${randomUUID()}.png`)}` },
    select: { case_id: true },
  })).case_id;
  const c = need("case");
  ids.device = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "digital", code: "E-01", title: "USB" }, select: { evidence_id: true } })).evidence_id;
  ids.clue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  // inside the device: a seed-style name (guessable) and an imported one (UUID)
  ids.seedFile = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-02", title: "Page",
    file_url: `/uploads/${file("seedInDevice", `${SEED_DIR}/page_1.png`)}`, container_clue_id: need("clue") }, select: { evidence_id: true } })).evidence_id;
  await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-03", title: "Photo",
    file_url: `/media/${file("uuidInDevice", `${randomUUID()}.png`)}`, container_clue_id: need("clue") } });
  // a hidden (Part B) person photo, not in a device
  await prisma.persons.create({ data: { case_id: c, full_name: "Hidden", person_role: "suspect", is_hidden_initially: true,
    photo_url: `/media/${file("hiddenPhoto", `${randomUUID()}.png`)}` } });
}, 120_000);

afterAll(async () => {
  for (const key of Object.values(keys)) rmSync(path.join(UP, key), { force: true });
  rmSync(path.join(UP, SEED_DIR), { recursive: true, force: true });
  await purgeTestCases({ numbers: [`TEST-FU-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `fu_${RUN}_` } } });
}, 60_000);

describe("without FILE_URL_SECRET (development)", () => {
  it("signing is off, so the signed-link guard is not mounted (as in src/server.ts)", () => {
    expect(fileSigningEnabled()).toBe(false);
  });

  it("Mayar's fallback: a guessable file inside a device is 404 on /uploads and /media, in any case spelling", T, async () => {
    for (const p of [`/uploads/${keys.seedInDevice}`, `/media/${keys.seedInDevice}`, `/uploads/${keys.seedInDevice.toUpperCase()}`]) {
      const r = await request(app).get(p);
      expect(r.status, p).toBe(404);
      expect(r.text).not.toContain(`fu seedInDevice ${RUN}`);
    }
    expect((await request(app).head(`/uploads/${keys.seedInDevice}`)).status).toBe(404);
  });

  it("a public file (the case cover) still opens", T, async () => {
    const r = await request(app).get(`/media/${keys.cover}`);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe(`fu cover ${RUN}`);
  });

  it("known limit, why production requires the key: an unguessable (UUID) device file or a hidden photo opens by its link alone", T, async () => {
    expect((await request(app).get(`/media/${keys.uuidInDevice}`)).status).toBe(200);
    expect((await request(app).get(`/media/${keys.hiddenPhoto}`)).status).toBe(200);
  });
});

describe("/api/files (Mayar's signed device links) without a valid signature", () => {
  it("no signature, a forged one, or another file's id is 403 and sends no file bytes", T, async () => {
    const id = String(need("seedFile"));
    const exp = Math.floor(Date.now() / 1000) + 3600;
    for (const q of ["", `?u=${need("admin")}&e=${exp}&s=${"A".repeat(32)}`, `?u=${need("admin")}&e=${exp}`]) {
      const r = await request(app).get(`/api/files/${id}${q}`);
      expect(r.status, q || "(no query)").toBe(403);
      expect(r.text).not.toContain(`fu seedInDevice ${RUN}`);
    }
  });
});
