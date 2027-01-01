import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { checkEnv } from "../../src/config/env-schema.js";

/* FILE_URL_SECRET (signed links to protected files) is required in production: without it the app
   must not start, so hidden (Part B) and players' files are never served by their link alone.
   In development it may be missing (signed links off) with a warning. Messages never show a value. */

const JWT = randomBytes(40).toString("base64url");
const STRONG = randomBytes(48).toString("base64url");
const base = (over: Record<string, string | undefined> = {}) => ({
  DATABASE_URL: "postgresql://user:pass@127.0.0.1:1/none",
  JWT_SECRET: JWT,
  ...over,
});
const errorsOf = (raw: Record<string, string | undefined>) => {
  const r = checkEnv(raw);
  if (r.ok) throw new Error("expected the check to fail");
  return r.errors;
};

describe("FILE_URL_SECRET in production", () => {
  it("missing → refused, with a clear message", () => {
    const errors = errorsOf(base({ NODE_ENV: "production" }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^FILE_URL_SECRET: FILE_URL_SECRET is required in production/);
  });

  it("empty (FILE_URL_SECRET=\"\") counts as missing → refused", () => {
    expect(errorsOf(base({ NODE_ENV: "production", FILE_URL_SECRET: "" }))[0]).toMatch(/required in production/);
  });

  it.each([
    ["too short", randomBytes(12).toString("base64url"), /at least 32 characters/],
    ["the same as JWT_SECRET", JWT, /must not be the same as JWT_SECRET/],
    ["too simple", "ab".repeat(20), /too simple/],
    ["a placeholder", `change-me-${randomBytes(30).toString("base64url")}`, /looks like a placeholder/],
  ])("weak (%s) → refused", (_label, secret, message) => {
    const errors = errorsOf(base({ NODE_ENV: "production", FILE_URL_SECRET: secret }));
    expect(errors.join("\n")).toMatch(message);
  });

  it("a strong key → accepted, no warning", () => {
    const r = checkEnv(base({ NODE_ENV: "production", FILE_URL_SECRET: STRONG }));
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.warnings).toEqual([]); expect(r.env.FILE_URL_SECRET).toBe(STRONG); }
  });

  it("no message ever contains a secret value", () => {
    const weak = randomBytes(12).toString("base64url");
    for (const raw of [
      base({ NODE_ENV: "production" }),
      base({ NODE_ENV: "production", FILE_URL_SECRET: weak }),
      base({ NODE_ENV: "production", FILE_URL_SECRET: JWT }),
      base({ NODE_ENV: "development", FILE_URL_SECRET: weak }),
    ]) {
      const r = checkEnv(raw);
      const text = r.ok ? r.warnings.join("\n") : r.errors.join("\n");
      expect(text).not.toContain(weak);
      expect(text).not.toContain(JWT);
      expect(text).not.toContain("pass@127.0.0.1");
    }
  });
});

describe("FILE_URL_SECRET outside production", () => {
  it("development without the key → starts, with a warning that signed links are off", () => {
    const r = checkEnv(base({ NODE_ENV: "development" }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.env.FILE_URL_SECRET).toBeUndefined();
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatch(/FILE_URL_SECRET is not set: signed file links are OFF/);
    }
  });

  it("NODE_ENV not set means development: allowed without the key", () => {
    const r = checkEnv(base());
    expect(r.ok && r.env.NODE_ENV).toBe("development");
  });

  it("a weak key is refused in development too (a set key is always checked)", () => {
    expect(errorsOf(base({ NODE_ENV: "development", FILE_URL_SECRET: "short" })).join("\n")).toMatch(/at least 32/);
  });

  it("test without the key → allowed (the guarded tests set their own key)", () => {
    expect(checkEnv(base({ NODE_ENV: "test" })).ok).toBe(true);
  });
});

describe("the rest of the configuration is unchanged", () => {
  it("DATABASE_URL and JWT_SECRET are still required", () => {
    const errors = errorsOf({ NODE_ENV: "development" });
    expect(errors.join("\n")).toMatch(/DATABASE_URL/);
    expect(errors.join("\n")).toMatch(/JWT_SECRET/);
  });

  it("defaults are kept (port, upload folder, default interview voice)", () => {
    const r = checkEnv(base());
    expect(r.ok).toBe(true);
    if (r.ok) expect([r.env.PORT, r.env.UPLOAD_DIR, r.env.GEMINI_TTS_DEFAULT_VOICE, r.env.GEMINI_TTS_MODEL]).toEqual([4000, "uploads", "Schedar", "gemini-3.8-flash-tts"]);
  });
});
