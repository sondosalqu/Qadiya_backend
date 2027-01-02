import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { signOriginal, ORIGINAL_TTL_SECONDS } from "../../src/services/import-original.service.js";
import { extractionSchema } from "../../src/importer/schema.js";
import { MISTAKES, reviewable, withMistakes } from "../importer/faulty-case.js";
import { purgeTestCases } from "./fixtures.js";
import { approveAll, commitConfirmed } from "./import-helpers.js";

/* Import Review: what the server lets through. The original is signed by the preview; the changes are found by the
   server; each confirmation belongs to one exact change of one exact case. Neon test branch only; its own admins and
   TEST-REV-… cases, deleted at the end. */

const app = createApp();
const EXAMPLE = readFileSync("tests/importer/template/QADIYA_Case_Example.docx");
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-REV-${RUN}`;
const T = { timeout: 120_000 };
const ids: bigint[] = [];
let admin = "", other = "";
let original: any, x0: any;

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const send = (what: "validate" | "commit", body: object, token = admin) => request(app).post(`/api/admin/cases/import/${what}`).set(auth(token)).send(body);
const preview = (file: Buffer, token = admin) => request(app).post("/api/admin/cases/import/preview").set(auth(token)).attach("file", file, "case.docx");
const edit = (n: string, change: (x: any) => void = () => {}, from = x0) => { const x = structuredClone(from); x.case.case_number = `${PREFIX}-${n}`; change(x); return x; };
const count = () => prisma.cases.count({ where: { case_number: { startsWith: PREFIX } } });
const errors = (r: any) => r.body.problems.filter((p: any) => p.level === "error").map((p: any) => p.code);

beforeAll(async () => {
  for (const k of ["a", "b"]) {
    const name = `rev_${k}_${RUN.toLowerCase()}`;
    const u = await prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() }, select: { user_id: true } });
    ids.push(u.user_id);
  }
  [admin, other] = ids.map((id) => signToken({ sub: String(id), role: "admin" }));
  const r = await preview(EXAMPLE);
  expect(r.status).toBe(200);
  original = r.body.original; x0 = r.body.extraction;
}, 60_000);
afterAll(async () => {
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { user_id: { in: ids } } });
}, 60_000);

describe("the signed original", () => {
  it("comes with the preview, for this admin, with its version and its end", () => {
    expect(original.extraction).toEqual(x0);
    expect(original.meta).toMatchObject({ admin: String(ids[0]), extraction_version: expect.any(String) });
    expect(original.meta.expires_at - original.meta.issued_at).toBe(ORIGINAL_TTL_SECONDS);
  });

  it("missing, wrong, expired or of another admin: refused in validate and in commit, nothing written", T, async () => {
    const x = edit("SIG");
    const { fingerprint } = (await send("validate", { original, extraction: x })).body;
    const approvals = { fingerprint, items: [] };
    const parsed = extractionSchema.parse(x0);
    const cases: [string, number, string, unknown, string][] = [
      ["missing", 422, "ORIGINAL_REQUIRED", undefined, admin],
      ["empty signature", 422, "ORIGINAL_INVALID", { ...original, signature: "" }, admin],
      ["wrong signature", 422, "ORIGINAL_INVALID", { ...original, signature: "A".repeat(43) }, admin],
      ["the edited case put in its place", 422, "ORIGINAL_INVALID", { ...original, extraction: x }, admin],
      ["a longer life", 422, "ORIGINAL_INVALID", { ...original, meta: { ...original.meta, expires_at: original.meta.expires_at + 9999 } }, admin],
      ["expired", 422, "ORIGINAL_EXPIRED", signOriginal(parsed, ids[0], Date.now() - (ORIGINAL_TTL_SECONDS + 5) * 1000), admin],
      ["another admin", 403, "ORIGINAL_OTHER_ADMIN", original, other],
    ];
    const before = await count();
    for (const [name, status, code, o, token] of cases)
      for (const what of ["validate", "commit"] as const) {
        const r = await send(what, { original: o, extraction: x, approvals }, token);
        expect([r.status, r.body.error?.code], `${name}, ${what}`).toEqual([status, code]);
      }
    expect(await count()).toBe(before);
  });

  it("a correct signature replaces no check: the schema and the references are still refused", T, async () => {
    for (const [path, change] of [
      ["statements.0.person", (x: any) => { x.statements[0].person = "P-99"; }],
      ["ground_truth.culprits", (x: any) => { x.ground_truth.culprits = []; }],
      ["persons.0.name", (x: any) => { x.persons[0].name = "X"; }],
      ["case.title", (x: any) => { x.case.title = "(missing)"; }],
    ] as [string, (x: any) => void][]) {
      const r = await commitConfirmed(app, admin, original, edit("REF", change));
      expect([r.status, r.body.error.code], path).toEqual([422, "NOT_READY"]);
      expect(r.body.problems.map((p: any) => p.path)).toContain(path);
    }
  });
});

describe("every reading error, with its issue taken out of the request", () => {
  it.each(MISTAKES)("$code is still there ($action)", T, async ({ code, action, swaps, drop }) => {
    const p = await preview(await withMistakes(swaps, drop));
    expect(p.status, JSON.stringify(p.body).slice(0, 300)).toBe(200);
    // MISSING_* and a case number: left as the reader made them
    const fixed = action === "fix" && code === "MISSING_CASE_NUMBER";
    const x = fixed ? structuredClone(p.body.extraction) : edit("DROP", () => {}, p.body.extraction);
    x.issues = []; x.unclassified = [];
    const v = await send("validate", { original: p.body.original, extraction: x });
    const c = await send("commit", { original: p.body.original, extraction: x, approvals: { fingerprint: v.body.fingerprint, items: [] } });
    expect(c.status).toBe(422);
    if (action === "exclude") {
      expect(v.body.changes).toContainEqual(expect.objectContaining({ kind: "lost", approval: true, reasons: expect.arrayContaining([expect.objectContaining({ code })]) }));
      if (v.body.ready) expect(c.body.error.code).toBe("CHANGES_NOT_CONFIRMED");
    } else {
      expect([v.body.ready, c.body.error.code]).toEqual([false, "NOT_READY"]);
      expect(errors(v)).toContain(code);
      // and no confirmation makes up for it
      expect((await commitConfirmed(app, admin, p.body.original, x)).body.error.code).toBe("NOT_READY");
      if (action === "block") expect(v.body.problems.find((q: any) => q.code === code).fix_in_word).toBe(true);
    }
  });
});

describe("confirmations", () => {
  const drop = (x: any) => { x.ground_truth.timeline.pop(); };
  it("an edited request is refused until each change is confirmed: a deletion, the solution, Part B, a lie", T, async () => {
    const before = await count();
    for (const [name, change] of Object.entries<(x: any) => void>({
      deletion: drop,
      person: (x) => { x.statements = x.statements.filter((s: any) => s.person !== "P-04"); x.persons = x.persons.filter((p: any) => p.key !== "P-04"); },
      culprit: (x) => { x.ground_truth.culprits[0].person = "P-04"; },
      visibility: (x) => { x.evidence.find((e: any) => e.key === "E-05").hidden = false; },
      lie: (x) => { x.characters[0].facts[0].truthful = true; },
      sheets: (x) => { delete x.characters; },
    })) {
      const x = edit("CONF", change);
      const v = await send("validate", { original, extraction: x });
      expect(v.body.ready, name).toBe(true);
      const all = approveAll(v.body);
      expect(all.items.length, name).toBeGreaterThan(0);
      for (const approvals of [undefined, { fingerprint: all.fingerprint, items: all.items.slice(1) }, { fingerprint: "", items: all.items }, { fingerprint: all.fingerprint, items: [...all.items, "0".repeat(32)] }]) {
        const r = await send("commit", { original, extraction: x, approvals });
        expect([r.status, r.body.error.code], name).toEqual([422, "CHANGES_NOT_CONFIRMED"]);
        expect(r.body.changes).toEqual(v.body.changes);
      }
    }
    expect(await count()).toBe(before);
  });

  it("a confirmation is not good for a request that was changed afterwards", T, async () => {
    const approvals = approveAll((await send("validate", { original, extraction: edit("AFTER", drop) })).body);
    for (const more of [(x: any) => { x.ground_truth.timeline.pop(); }, (x: any) => { x.case.title = "Another title"; }, (x: any) => { x.evidence.find((e: any) => e.key === "E-05").hidden = false; },
      (x: any) => { x.ground_truth.timeline[0].event = "Something else"; }]) {
      const r = await send("commit", { original, extraction: edit("AFTER", (x) => { drop(x); more(x); }), approvals });
      expect([r.status, r.body.error.code]).toEqual([422, "CHANGES_NOT_CONFIRMED"]);
    }
    // the same change of another file
    const file = await preview(await withMistakes([["Hatem Saleh", "Nobody Known", 2]]));
    const r = await send("commit", { original: file.body.original, extraction: edit("AFTER", drop, file.body.extraction), approvals });
    expect(r.body.error.code).toBe("CHANGES_NOT_CONFIRMED");
    expect(await prisma.cases.count({ where: { case_number: `${PREFIX}-AFTER` } })).toBe(0);
  });

  it("without any change it is saved, and NOT SAVED says only what has no place in the database", T, async () => {
    const r = await commitConfirmed(app, admin, original, edit("SAME"));
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
    expect(r.body.notSaved.every((n: any) => n.kind === "not_stored")).toBe(true);
    expect(r.body.notSaved.map((n: any) => n.what)).toEqual(["the role and charge of Rami Qadri", "the elimination of Hatem Saleh"]);
  });

  it("a file with several mistakes: corrected, left out on purpose, saved, and all of it listed", T, async () => {
    const p = await preview(await reviewable());
    expect(errors(p)).toEqual(["MISSING_CASE_NUMBER"]);
    expect(p.body.changes.every((c: any) => c.kind === "lost" && c.approval)).toBe(true);
    const x = edit("MANY", (y) => { y.evidence.find((e: any) => e.key === "E-05").hidden = false; }, p.body.extraction);
    const r = await commitConfirmed(app, admin, p.body.original, x);
    expect(r.status, JSON.stringify(r.body).slice(0, 600)).toBe(201);
    const gone = r.body.notSaved.filter((n: any) => n.kind === "excluded");
    for (const text of ["Empty cash drawer", "I heard a car stop in the alley", "Rami Qadri strikes Saeed Qadri", "Arrived at 05:30, after the death."])
      expect(gone.some((n: any) => n.text.includes(text) && n.location), text).toBe(true);
    // the red herring with the unknown exhibit: one item, one cause, listed once
    expect(r.body.notSaved.filter((n: any) => n.text?.startsWith("E-02 — ")).map((n: any) => n.kind)).toEqual(["excluded"]);
    // what is listed is really not there, and the rest is
    const id = BigInt(r.body.caseId);
    const [ev, st, tl] = await Promise.all([
      prisma.evidence_items.findMany({ where: { case_id: id }, select: { code: true, title: true, is_hidden_initially: true } }),
      prisma.statements.findMany({ where: { case_id: id }, select: { statement_text: true } }),
      prisma.solution_timeline.findMany({ where: { case_id: id }, select: { title: true } })]);
    expect(ev.some((e) => e.title === "Empty cash drawer")).toBe(false);
    expect(ev.find((e) => e.code === "E-05")!.is_hidden_initially).toBe(false);
    expect(st.some((s) => s.statement_text.includes("heard a car"))).toBe(false);
    expect(tl.map((t) => t.title)).toEqual(["Rami Qadri parks in the alley", "Rami Qadri leaves through the back door"]);
  });
});

describe("NOT SAVED: evidence not connected", () => {
  it("a line without any reference has no other entry, so it stays in the list", T, async () => {
    const p = await preview(await withMistakes([["E-02 — ", "Old drawer — "]]));
    const g = p.body.extraction.ground_truth.not_connected;
    expect(g).toEqual([{ ref: null, text: expect.stringContaining("Old drawer") }]);
    const r = await commitConfirmed(app, admin, p.body.original, edit("NOREF", () => {}, p.body.extraction));
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
    expect(r.body.notSaved.filter((n: any) => n.text === g[0].text)).toMatchObject([{ kind: "not_stored", what: "evidence not connected to the crime" }]);
  });
});

describe("older Word files", () => {
  it.each(["cases/QD-003_The_Night_Bus.docx", "cases/QD-008_The_Library.docx", "external/QD-204_The_Blue_Ledger.docx", "fixtures/QD-002_The_Olive_Press.docx"].map((f) => f.replace(/^external/, "cases/external")))(
    "%s is saved without anything to confirm", T, async (file) => {
      const p = await preview(readFileSync(`tests/importer/${file}`));
      expect(p.body.changes).toEqual([]);
      const x = edit(file.replace(/\W/g, "").slice(-16, -4), () => {}, p.body.extraction);
      const { fingerprint } = (await send("validate", { original: p.body.original, extraction: x })).body;
      const r = await send("commit", { original: p.body.original, extraction: x, approvals: { fingerprint, items: [] } });
      expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(201);
    });
});
