import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { createHmac, hkdfSync } from "node:crypto";
import { canonicalJson } from "../../src/utils/canonical.js";

/* The signed original of an import: which signatures are accepted, and with which key. */
const env: { FILE_URL_SECRET?: string; NODE_ENV: string } = { NODE_ENV: "test" };
vi.mock("../../src/config/env.js", () => ({ env }));
const SECRET = "made-up-key-for-this-test-only-not-a-real-one";
const fresh = async () => { vi.resetModules(); return import("../../src/services/import-original.service.js"); };
const { extractCase, EXTRACTION_VERSION } = await import("../../src/importer/extract.js");
const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v));                    // as it travels
const code = (f: () => unknown) => { try { f(); return "accepted"; } catch (e) { return (e as { code: string }).code; } };

beforeEach(() => { env.FILE_URL_SECRET = SECRET; env.NODE_ENV = "test"; });

describe("canonicalJson", () => {
  it("does not depend on the order of the keys, and refuses what JSON cannot hold", () => {
    expect(canonicalJson({ b: [1, { d: null, c: "é" }], a: true, z: undefined })).toBe('{"a":true,"b":[1,{"c":"é","d":null}]}');
    expect(canonicalJson({ a: "1" })).not.toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson(["a,b"])).not.toBe(canonicalJson(["a", "b"]));
    for (const bad of [NaN, Infinity, 1n, () => 1, [undefined]]) expect(() => canonicalJson(bad)).toThrow(TypeError);
    let deep: unknown = 1; for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(TypeError);
  });
});

describe("the signature", () => {
  it("accepts what it signed, in any order of keys", async () => {
    const s = await fresh();
    const o = wire(s.signOriginal(x, 7n));
    expect(o.meta).toMatchObject({ admin: "7", extraction_version: EXTRACTION_VERSION, expires_at: o.meta.issued_at + s.ORIGINAL_TTL_SECONDS });
    expect(s.verifyOriginal(o, 7n)).toEqual(x);
    expect(s.verifyOriginal({ ...o, extraction: Object.fromEntries(Object.entries(o.extraction).reverse()) }, 7n)).toEqual(x);
  });
  it("refuses a missing, empty, changed or misplaced one", async () => {
    const s = await fresh();
    const o = wire(s.signOriginal(x, 7n));
    for (const none of [undefined, null]) expect(code(() => s.verifyOriginal(none, 7n))).toBe("ORIGINAL_REQUIRED");
    const flipped = (o.signature[0] === "A" ? "B" : "A") + o.signature.slice(1);
    const bad: unknown[] = [{}, "x", 5, [], { ...o, signature: "" }, { ...o, signature: undefined }, { ...o, signature: flipped }, { ...o, signature: o.signature + "=" }, { ...o, signature: [o.signature] },
      { ...o, meta: undefined }, { ...o, extraction: undefined }, { ...o, extraction: { ...o.extraction, issues: [{ level: "error", code: "X", message: "", location: null }] } },
      { ...o, extraction: { ...o.extraction, evidence: o.extraction.evidence.slice(1) } },
      { ...o, meta: { ...o.meta, admin: "8" } }, { ...o, meta: { ...o.meta, expires_at: o.meta.expires_at + 1 } }, { ...o, meta: { ...o.meta, extra: 1 } }];
    for (const b of bad) expect(code(() => s.verifyOriginal(b, 7n)), JSON.stringify(b)?.slice(0, 80)).toBe("ORIGINAL_INVALID");
  });
  it("is for one admin, for a limited time, and for this version of the reader", async () => {
    const s = await fresh();
    const o = wire(s.signOriginal(x, 7n));
    expect(code(() => s.verifyOriginal(o, 8n))).toBe("ORIGINAL_OTHER_ADMIN");
    const end = o.meta.expires_at * 1000;
    expect(code(() => s.verifyOriginal(o, 7n, end - 1000))).toBe("accepted");
    expect(code(() => s.verifyOriginal(o, 7n, end))).toBe("ORIGINAL_EXPIRED");
    const key = Buffer.from(hkdfSync("sha256", SECRET, "", "qadiya/import-original/v1", 32));
    const meta = { ...o.meta, extraction_version: "old" };
    const signature = createHmac("sha256", key).update(`qadiya-import-original-v1\n${canonicalJson({ extraction: o.extraction, meta })}`).digest("base64url");
    expect(code(() => s.verifyOriginal({ extraction: o.extraction, meta, signature }, 7n))).toBe("ORIGINAL_OUTDATED");
  });
});

describe("the key", () => {
  it("is not the file link key itself, and not an empty or known one", async () => {
    const s = await fresh();
    const o = wire(s.signOriginal(x, 7n));
    const text = `qadiya-import-original-v1\n${canonicalJson({ extraction: o.extraction, meta: o.meta })}`;
    for (const key of [SECRET, "", "undefined", Buffer.alloc(32)])
      expect(code(() => s.verifyOriginal({ ...o, signature: createHmac("sha256", key).update(text).digest("base64url") }, 7n))).toBe("ORIGINAL_INVALID");
  });
  it("development without FILE_URL_SECRET: a random key of this process", async () => {
    env.FILE_URL_SECRET = undefined; env.NODE_ENV = "development";
    const a = await fresh();
    const o = wire(a.signOriginal(x, 7n));
    expect(code(() => a.verifyOriginal(o, 7n))).toBe("accepted");
    for (const key of ["", Buffer.alloc(32)])
      expect(code(() => a.verifyOriginal({ ...o, signature: createHmac("sha256", key).update(`qadiya-import-original-v1\n${canonicalJson({ extraction: o.extraction, meta: o.meta })}`).digest("base64url") }, 7n))).toBe("ORIGINAL_INVALID");
    const b = await fresh();                                                    // the server started again
    expect(code(() => b.verifyOriginal(o, 7n))).toBe("ORIGINAL_INVALID");
  });
  it("production without FILE_URL_SECRET signs nothing", async () => {
    env.FILE_URL_SECRET = undefined; env.NODE_ENV = "production";
    const s = await fresh();
    expect(() => s.signOriginal(x, 7n)).toThrow(/FILE_URL_SECRET/);
  });
});
