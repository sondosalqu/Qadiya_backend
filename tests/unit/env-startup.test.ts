import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";

/* The configuration is checked when the server starts, BEFORE it listens: a production server
   without a (strong) FILE_URL_SECRET exits with code 1 and never opens its port.
   Each run is a real child process; DATABASE_URL points nowhere (127.0.0.1:1), so no database is used,
   and every variable read here is given explicitly (dotenv never overrides a variable already set). */

const PORT = 41000 + Math.floor(Math.random() * 2000);
const JWT = randomBytes(40).toString("base64url");
const run = (script: string, over: Record<string, string>) =>
  spawnSync(process.execPath, ["--import", "tsx", script], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:1/none",
      JWT_SECRET: JWT,
      PORT: String(PORT),
      FILE_URL_SECRET: "",
      ...over,
    },
  });
const portIsClosed = () => new Promise<boolean>((resolve) => {
  const s = net.connect(PORT, "127.0.0.1");
  s.once("connect", () => { s.destroy(); resolve(false); });
  s.once("error", () => resolve(true));
});
const T = { timeout: 90_000 };

describe("starting the server", () => {
  it("production without FILE_URL_SECRET: exits 1 before listening, with a clear message", T, async () => {
    const r = run("src/server.ts", { NODE_ENV: "production" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FILE_URL_SECRET is required in production/);
    expect(r.stdout + r.stderr).not.toMatch(/QADIYA API running/);
    expect(r.stdout + r.stderr).not.toContain(JWT);
    expect(await portIsClosed()).toBe(true);
  });

  it("production with a weak FILE_URL_SECRET: exits 1 before listening, the value is not printed", T, async () => {
    const weak = randomBytes(10).toString("base64url");
    const r = run("src/server.ts", { NODE_ENV: "production", FILE_URL_SECRET: weak });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FILE_URL_SECRET must be at least 32 characters/);
    expect(r.stdout + r.stderr).not.toContain(weak);
    expect(r.stdout + r.stderr).not.toMatch(/QADIYA API running/);
    expect(await portIsClosed()).toBe(true);
  });

  it("development without FILE_URL_SECRET: the configuration loads, with a warning", T, () => {
    const r = run("tests/unit/fixtures/load-env.ts", { NODE_ENV: "development" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/ENV_OK development/);
    expect(r.stderr).toMatch(/FILE_URL_SECRET is not set: signed file links are OFF/);
  });

  it("production with a strong FILE_URL_SECRET: the configuration loads, no warning", T, () => {
    const r = run("tests/unit/fixtures/load-env.ts", { NODE_ENV: "production", FILE_URL_SECRET: randomBytes(48).toString("base64url") });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/ENV_OK production/);
    expect(r.stderr).not.toMatch(/FILE_URL_SECRET/);
  });
});
