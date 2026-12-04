import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { createFinding } from "../../src/services/finding.service.js";

/* The Evidence page (GET /api/cases/:caseId/evidence, read only), on the Neon test branch.
   Police materials: only visible ones, never one inside a device (new or older form).
   Findings: only the player's own; never clue_id / matched_region_id.
   Every hidden text carries HID-<run> so the whole JSON can be searched for it. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const HID = `HID-${RUN}`;
const T = { timeout: 90_000 };

const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => {
  const v = ids[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);   // never an undefined filter
  return v;
};
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const get = (who: string, caseKey = "case") => request(app).get(`/api/cases/${need(caseKey)}/evidence`).set(auth(who));
const progressOf = async (who: string) => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need("case"), user_id: need(who) } }, select: { progress_id: true },
})).progress_id;

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `ev_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }
  for (const k of ["case", "draft"])   // "case" is published once filled
    ids[k] = (await prisma.cases.create({
      data: { case_number: `TEST-EV-${k}-${RUN}`, title: "Evidence", case_type: "theft", created_by: need("admin"), publish_status: "draft" },
      select: { case_id: true },
    })).case_id;
  const c = need("case");

  ids.p1 = (await prisma.persons.create({ data: { case_id: c, full_name: "Visible", person_role: "suspect" }, select: { person_id: true } })).person_id;
  ids.ph = (await prisma.persons.create({ data: { case_id: c, full_name: `Hidden ${HID}`, person_role: "suspect", is_hidden_initially: true }, select: { person_id: true } })).person_id;

  const ev = async (k: string, code: string, title: string, extra: object = {}) => {
    ids[k] = (await prisma.evidence_items.create({
      data: { case_id: c, origin_type: "police", media_type: "object", code, title, ...extra }, select: { evidence_id: true },
    })).evidence_id;
  };
  await ev("visible", "E-01", "Knife", { associated_person_id: need("p1"), collected_location: "Kitchen" });
  await ev("hidden", "E-02", `Glove ${HID}`, { is_hidden_initially: true });
  await ev("withHiddenPerson", "E-03", "Phone", { associated_person_id: need("ph") });
  await ev("device", "E-04", "USB drive", { media_type: "digital" });
  ids.devClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  await ev("inDevice", "E-05", `Photo in USB ${HID}`, { container_clue_id: need("devClue") });
  await ev("inDeviceOld", "E-06", `Page in diary ${HID}`, { collected_location: "BOOK-DIARY-01" });
  ids.rule = (await prisma.unlock_rules.create({
    data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need("devClue"), unlock_evidence_id: need("hidden") }, select: { rule_id: true },
  })).rule_id;
  ids.clue = (await prisma.clues.create({ data: { case_id: c, code: "CL-01", title: "Answer clue" }, select: { clue_id: true } })).clue_id;

  await publishFixtures(need("case"));   // filled as a draft, then published (v4.9)
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);

  // a finding of A (with a clue: the answer must never be sent) and one of B
  ids.fa = (await createFinding({ progressId: await progressOf("a"), caseId: c, title: "A's finding", description: null, mediaType: "image",
    fileUrl: null, thumbnailUrl: null, createdVia: "manual", srcEvidenceId: need("visible"), clueId: need("clue"), ocrText: "read by A" })).evidenceId;
  ids.fb = (await createFinding({ progressId: await progressOf("b"), caseId: c, title: `B's finding ${HID}`, description: null, mediaType: "image",
    fileUrl: null, thumbnailUrl: null, createdVia: "manual" })).evidenceId;
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-EV-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { username: { startsWith: `ev_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("access", () => {
  it("401 without a token, 403 before opening the case, 404 for a draft or missing case, 422 for a bad id", T, async () => {
    expect((await request(app).get(`/api/cases/${need("case")}/evidence`)).status).toBe(401);
    expect((await get("c")).status).toBe(403);
    expect((await get("a", "draft")).status).toBe(404);
    expect((await request(app).get(`/api/cases/999999999999/evidence`).set(auth("a"))).status).toBe(404);
    expect((await request(app).get(`/api/cases/abc/evidence`).set(auth("a"))).status).toBe(422);
  });
});

describe("police materials", () => {
  it("only visible exhibits outside every device; nothing hidden anywhere in the answer", T, async () => {
    const r = await get("a");
    expect(r.status).toBe(200);
    expect(r.body.police.map((e: any) => e.code)).toEqual(["E-01", "E-03", "E-04"]);
    const all = JSON.stringify(r.body);
    expect(all).not.toContain(HID);
    for (const k of ["hidden", "inDevice", "inDeviceOld"]) expect(all, k).not.toContain(`"evidence_id":"${need(k)}"`);
  });

  it("an associated person is named only while visible", T, async () => {
    const police = (await get("a")).body.police;
    expect(police.find((e: any) => e.code === "E-01").associated_person_id).toBe(String(need("p1")));
    expect(police.find((e: any) => e.code === "E-03").associated_person_id).toBeNull();
  });

  it("a hidden exhibit appears for the player it was unlocked for, never for another", T, async () => {
    await prisma.progress_unlocks.create({ data: { progress_id: await progressOf("a"), rule_id: need("rule") } });
    expect((await get("a")).body.police.map((e: any) => e.code)).toContain("E-02");
    const b = await get("b");
    expect(b.body.police.map((e: any) => e.code)).not.toContain("E-02");
    expect(JSON.stringify(b.body)).not.toContain(`Glove ${HID}`);
  });

  it("files inside a device stay out of the list even after the player could see them otherwise", T, async () => {
    const codes = (await get("a")).body.police.map((e: any) => e.code);
    expect(codes).not.toContain("E-05");
    expect(codes).not.toContain("E-06");
  });
});

describe("findings", () => {
  it("each player gets only his own findings", T, async () => {
    const a = (await get("a")).body.findings;
    expect(a.map((f: any) => f.evidence_id)).toEqual([String(need("fa"))]);
    expect(a[0]).toMatchObject({ title: "A's finding", created_via: "manual", ocr_text: "read by A", from: { evidence_id: String(need("visible")) } });
    expect(a[0].display_code).toMatch(/^F-\d{3}$/);
    const b = (await get("b")).body.findings;
    expect(b.map((f: any) => f.evidence_id)).toEqual([String(need("fb"))]);
    expect(JSON.stringify((await get("a")).body)).not.toContain(`B's finding`);
  });

  it("never sends what tells the solution: clue_id, matched_region_id, the clue itself", T, async () => {
    const all = JSON.stringify((await get("a")).body);
    for (const field of ["clue_id", "matched_region_id", "importance", "personality_prompt", "is_hidden_initially", "container_clue_id"])
      expect(all, field).not.toContain(field);
    expect(all).not.toContain("Answer clue");
    expect(all).not.toContain(`"${need("clue")}"`);
  });
});
