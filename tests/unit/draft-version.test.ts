import { describe, it, expect } from "vitest";
import { checkVersion, readIfMatch, versionOf } from "../../src/services/draft-version.service.js";

const code = async (f: () => unknown) => { try { await f(); return "ok"; } catch (e) { const x = e as { status: number; code: string }; return `${x.status} ${x.code}`; } };

describe("the version of a part", () => {
  it("depends on the values only: not on the order of the keys; any value, null, or the part itself changes it", () => {
    const v = versionOf("points:v1", { a: 1, b: null });
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(versionOf("points:v1", { b: null, a: 1 })).toBe(v);
    const others = [versionOf("points:v1", { a: 2, b: null }), versionOf("points:v1", { a: 1, b: "null" }), versionOf("points:v1", { a: "1", b: null }),
      versionOf("points:v1", { a: 1, b: "" }), versionOf("points:v2", { a: 1, b: null }), versionOf("rule:v1", { a: 1, b: null })];
    expect(new Set([v, ...others]).size).toBe(7);
  });

  it("stays the same between releases (a page that is open keeps working)", () => {
    expect(versionOf("points:v1", { initial_points: 100 })).toBe("433bffa6c19f637b0dbb9462e449c3110c2250a19198653c1c040e530842b75c");
  });
});

describe("If-Match", () => {
  const v = "ab".repeat(32);
  it("takes our version with or without quotes", () => {
    for (const h of [v, `"${v}"`, ` "${v}" `]) expect(readIfMatch(h)).toBe(v);
  });
  it("missing is 428; anything that is not one version of ours is 400", async () => {
    for (const h of [undefined, "", "  "]) expect(await code(() => readIfMatch(h)), String(h)).toBe("428 VERSION_REQUIRED");
    for (const h of ["*", '"*"', `W/"${v}"`, `"${v}", "${v}"`, `"${v}`, `${v}"`, v.toUpperCase(), v.slice(1), `${v}0`, '""', "null"])
      expect(await code(() => readIfMatch(h)), h).toBe("400 INVALID_VERSION");
  });
  it("another version is 409, and only then is the current part made", async () => {
    let made = 0;
    const current = () => { made++; return {}; };
    expect(await code(() => checkVersion(v, v, "It", current))).toBe("ok");
    expect(made).toBe(0);
    expect(await code(() => checkVersion(v, "cd".repeat(32), "It", current))).toBe("409 DRAFT_CHANGED");
    expect(made).toBe(1);
  });
});
