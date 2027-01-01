import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { signedFileUrl } from "../../src/services/file-access.service.js";

/* A token stays valid until it expires (30 days with Remember me). An account that was disabled, deleted or
   lost the admin role must lose its access at once, on every endpoint. Needs the Neon test branch. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8);
const T = { timeout: 120_000 };
const ids: bigint[] = [];
const make = async (k: string, role: "admin" | "investigator") => {
  const name = `da_${RUN}_${k}`;
  const u = await prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() }, select: { user_id: true } });
  ids.push(u.user_id);
  return { id: u.user_id, token: signToken({ sub: String(u.user_id), role }, "30d") };
};
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

/** every endpoint of src/routes, read from the source so a new one is covered too */
const endpoints = (() => {
  const dir = new URL("../../src/routes/", import.meta.url);
  const mount = new Map([...readFileSync(new URL("index.ts", dir), "utf8").matchAll(/apiRouter\.use\("([^"]+)",\s*(\w+)\)/g)].map((m) => [m[2], m[1]]));
  const out: { method: "get" | "post" | "put" | "patch" | "delete"; path: string }[] = [];
  for (const f of readdirSync(dir).filter((n) => n !== "index.ts"))
    for (const m of readFileSync(new URL(f, dir), "utf8").matchAll(/^\s*(\w+)\.(get|post|put|patch|delete)\(\s*"([^"]+)"/gm)) {
      if (!mount.has(m[1])) throw new Error(`${f}: ${m[1]} is not mounted`);
      out.push({ method: m[2] as "get", path: `/api${mount.get(m[1])}${m[3] === "/" ? "" : m[3]}`.replace(/:\w+/g, "1") });
    }
  return out;
})();
// /api/files has no token: its signed link names the player (the next test)
const PUBLIC = /^\/api\/files\/1$|^\/api\/auth\/(register|verify-email|resend-code|forgot-password|reset-password|login)$/;

let admin: Awaited<ReturnType<typeof make>>, player: typeof admin, gone: typeof admin, demoted: typeof admin;
beforeAll(async () => {
  admin = await make("admin", "admin"); player = await make("player", "investigator"); gone = await make("gone", "admin"); demoted = await make("demoted", "admin");
}, 120_000);
afterAll(async () => { await prisma.users.deleteMany({ where: { user_id: { in: ids } } }); await prisma.$disconnect(); });

describe("an account that lost its access", () => {
  it("works before it is disabled", T, async () => {
    expect((await request(app).get("/api/admin/cases").set(as(admin.token))).status).toBe(200);
    expect((await request(app).get("/api/auth/me").set(as(player.token))).status).toBe(200);
  });

  it("its old token opens no protected endpoint once it is disabled, and works again when enabled", T, async () => {
    await prisma.users.updateMany({ where: { user_id: { in: [admin.id, player.id] } }, data: { is_active: false } });
    const guarded = endpoints.filter((e) => !PUBLIC.test(e.path));
    expect(guarded.length).toBeGreaterThan(60);
    const opened: string[] = [];
    for (const who of [admin, player])
      await Promise.all(guarded.map(async (e) => {
        const r = await request(app)[e.method](e.path).set(as(who.token));
        if (r.status !== 401 || r.body.error?.code !== "INVALID_TOKEN") opened.push(`${e.method} ${e.path} ${r.status} ${r.body.error?.code}`);
      }));
    expect(opened).toEqual([]);
    await prisma.users.update({ where: { user_id: player.id }, data: { is_active: true } });
    expect((await request(app).get("/api/auth/me").set(as(player.token))).status).toBe(200);
  });

  it("a signed file link of a disabled account stops too", T, async () => {
    const link = (id: bigint) => { const u = new URL(signedFileUrl("/uploads/none.jpg", 999999999n, id)!, "http://x"); return request(app).get(u.pathname + u.search); };
    expect((await link(player.id)).status).toBe(404);   // the signature is good, there is no such file
    expect((await link(admin.id)).status).toBe(403);    // disabled above
  });

  it("a deleted account's token is refused", T, async () => {
    await prisma.users.delete({ where: { user_id: gone.id } });
    expect((await request(app).get("/api/admin/cases").set(as(gone.token))).status).toBe(401);
  });

  it("an admin who became a player is not an admin with the old token", T, async () => {
    await prisma.users.update({ where: { user_id: demoted.id }, data: { role: "investigator" } });
    expect((await request(app).get("/api/admin/cases").set(as(demoted.token))).status).toBe(403);
    expect((await request(app).get("/api/auth/me").set(as(demoted.token))).status).toBe(200);
  });

  it("a player's token never gains the admin role", T, async () => {
    const t = signToken({ sub: String(player.id), role: "admin" });
    expect((await request(app).get("/api/admin/cases").set(as(t))).status).toBe(403);
  });
});
