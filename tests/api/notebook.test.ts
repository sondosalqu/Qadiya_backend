import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { createFinding } from "../../src/services/finding.service.js";

/* The player's Notebook, on the Neon test branch: notes belong to the token's player only,
   attachments only to records he can see now. Builds its own cases and deletes them at the end. */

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
const base = (caseKey = "case") => `/api/cases/${need(caseKey)}/notes`;
const ref = (kind: string, k: string) => ({ kind, ref_id: String(need(k)) });
const progressOf = async (who: string, caseKey = "case") => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need(caseKey), user_id: need(who) } }, select: { progress_id: true },
})).progress_id;
const countNotes = async (who: string) => prisma.notebook_notes.count({ where: { progress_id: await progressOf(who) } });

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `nb_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }
  for (const k of ["case", "other"])
    ids[k] = (await prisma.cases.create({
      data: { case_number: `TEST-NB-${k}-${RUN}`, title: "Notebook", case_type: "theft", created_by: need("admin"), publish_status: "draft" },
      select: { case_id: true },
    })).case_id;
  const c = need("case");

  const person = async (k: string, caseKey: string, name: string, hidden = false) => {
    ids[k] = (await prisma.persons.create({ data: { case_id: need(caseKey), full_name: name, person_role: "suspect", is_hidden_initially: hidden }, select: { person_id: true } })).person_id;
  };
  await person("p1", "case", "Visible Person");
  await person("ph", "case", `Hidden Person ${HID}`, true);
  await person("pOther", "other", "Other Case Person");

  const st = async (k: string, p: string, text: string, hidden = false) => {
    ids[k] = (await prisma.statements.create({ data: { case_id: c, person_id: need(p), statement_type: "witness", statement_text: text, is_hidden_initially: hidden }, select: { statement_id: true } })).statement_id;
  };
  await st("s1", "p1", "I saw a car.");
  await st("sHidden", "p1", `Hidden statement ${HID}`, true);
  await st("sOfHidden", "ph", `Statement of hidden ${HID}`);

  const ev = async (k: string, code: string, title: string, extra: object = {}) => {
    ids[k] = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", code, title, ...extra }, select: { evidence_id: true } })).evidence_id;
  };
  await ev("e1", "E-01", "Knife");
  await ev("eHidden", "E-02", `Glove ${HID}`, { is_hidden_initially: true });
  await ev("device", "E-03", "USB", { media_type: "digital" });
  ids.devClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  await ev("eInDevice", "E-04", `File in USB ${HID}`, { container_clue_id: need("devClue") });
  ids.rule = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need("devClue"), unlock_person_id: need("ph") }, select: { rule_id: true } })).rule_id;

  await publishFixtures(need("case"), need("other"));   // filled as a draft, then published (v4.9)
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
  expect((await request(app).post(`/api/cases/${need("other")}/open`).set(auth("a"))).status).toBe(200);

  const finding = async (who: string, title: string) => (await createFinding({ progressId: await progressOf(who), caseId: c, title, description: null,
    mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual" })).evidenceId;
  ids.fA = await finding("a", "A finding");
  ids.fB = await finding("b", `B finding ${HID}`);
  const event = async (who: string, title: string) => (await prisma.timeline_events.create({
    data: { progress_id: await progressOf(who), event_time: new Date("2026-10-14T20:00:00Z"), title, claim_status: "documented", src_evidence_id: need("e1") },
    select: { event_id: true },
  })).event_id;
  ids.tA = await event("a", "A event");
  ids.tB = await event("b", `B event ${HID}`);
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [`TEST-NB-case-${RUN}`, `TEST-NB-other-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `nb_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("access and input", () => {
  it("401 / 403 / 404 / 422 like the other player routes", T, async () => {
    expect((await request(app).get(base())).status).toBe(401);
    expect((await request(app).get(base()).set(auth("c"))).status).toBe(403);
    expect((await request(app).get(`/api/cases/999999999999/notes`).set(auth("a"))).status).toBe(404);
    expect((await request(app).get(`/api/cases/abc/notes`).set(auth("a"))).status).toBe(422);
  });

  it("never accepts progress_id (or any unknown field) from the request", T, async () => {
    const r = await request(app).post(base()).set(auth("a")).send({ category: "question", title: "x", progress_id: String(await progressOf("b")) });
    expect(r.status).toBe(422);
    expect(await countNotes("b")).toBe(0);
  });

  it("refuses a missing title, an unknown category, a body over 20 000 chars and more than 20 attachments", T, async () => {
    for (const body of [{ category: "question", title: "  " }, { category: "theory", title: "x" }, { category: "question", title: "x", body: "a".repeat(20_001) },
                        { category: "question", title: "x", attachments: Array.from({ length: 21 }, () => ref("person", "p1")) }])
      expect((await request(app).post(base()).set(auth("a")).send(body)).status, JSON.stringify(body).slice(0, 60)).toBe(422);
  });
});

describe("notes and attachments", () => {
  let noteId: string;

  it("creates a note with attachments the player can see; titles are read from the records", T, async () => {
    const r = await request(app).post(base()).set(auth("a")).send({
      category: "hypothesis", title: "Who had the car?", body: "Check the garage.",
      attachments: [ref("person", "p1"), ref("evidence", "e1"), ref("evidence", "fA"), ref("statement", "s1"), ref("timeline_event", "tA"), ref("person", "p1")],
    });
    expect(r.status).toBe(201);
    noteId = r.body.note.note_id;
    expect(r.body.note).toMatchObject({ category: "hypothesis", title: "Who had the car?", body: "Check the garage.", is_pinned: false });
    const titles = r.body.note.attachments.map((a: any) => `${a.kind}:${a.title}`);
    expect(titles).toEqual(expect.arrayContaining(["evidence:E-01: Knife", "evidence:F-001: A finding", "person:Visible Person",
                                                    "statement:Visible Person: I saw a car.", "timeline_event:A event"]));
    expect(r.body.note.attachments).toHaveLength(5);                                   // the duplicate person once
  });

  it("refuses (404) anything not visible to this player, and saves nothing then", T, async () => {
    const before = await countNotes("a");
    for (const [kind, k] of [["person", "ph"], ["person", "pOther"], ["evidence", "eHidden"], ["evidence", "eInDevice"], ["evidence", "fB"],
                             ["statement", "sHidden"], ["statement", "sOfHidden"], ["timeline_event", "tB"]] as const) {
      const r = await request(app).post(base()).set(auth("a")).send({ category: "question", title: "x", attachments: [ref("person", "p1"), ref(kind, k)] });
      expect(r.status, `${kind} ${k}`).toBe(404);
      expect(r.body.error?.code ?? r.body.code, `${kind} ${k}`).toBe("REF_NOT_FOUND");
      const add = await request(app).post(`${base()}/${noteId}/attachments`).set(auth("a")).send(ref(kind, k));
      expect(add.status, `add ${kind} ${k}`).toBe(404);
    }
    expect(await request(app).post(`${base()}/${noteId}/attachments`).set(auth("a")).send({ kind: "person", ref_id: "999999999999" }).then((r) => r.status)).toBe(404);
    expect(await countNotes("a")).toBe(before);
    const all = JSON.stringify((await request(app).get(base()).set(auth("a"))).body);
    expect(all).not.toContain(HID);
  });

  it("a hidden person can be attached once it is unlocked for this player", T, async () => {
    await prisma.progress_unlocks.create({ data: { progress_id: await progressOf("a"), rule_id: need("rule") } });
    const r = await request(app).post(`${base()}/${noteId}/attachments`).set(auth("a")).send(ref("person", "ph"));
    expect(r.status).toBe(201);
    expect(r.body.note.attachments.map((a: any) => a.ref_id)).toContain(String(need("ph")));
    const again = await request(app).post(`${base()}/${noteId}/attachments`).set(auth("a")).send(ref("person", "ph"));
    expect(again.status).toBe(200);                                                     // already there: not added twice
    expect(again.body.note.attachments.filter((a: any) => a.ref_id === String(need("ph")))).toHaveLength(1);
    // B never unlocked it
    const b = await request(app).post(base()).set(auth("b")).send({ category: "question", title: "x", attachments: [ref("person", "ph")] });
    expect(b.status).toBe(404);
  });

  it("updates fields, replaces the attachment set, removes one attachment", T, async () => {
    const r = await request(app).patch(`${base()}/${noteId}`).set(auth("a")).send({ title: "Renamed", body: null, attachments: [ref("person", "p1")] });
    expect(r.status).toBe(200);
    expect(r.body.note).toMatchObject({ title: "Renamed", body: null });
    expect(r.body.note.attachments.map((a: any) => a.kind)).toEqual(["person"]);
    const bad = await request(app).patch(`${base()}/${noteId}`).set(auth("a")).send({ attachments: [ref("evidence", "eHidden")] });
    expect(bad.status).toBe(404);
    expect((await request(app).get(base()).set(auth("a"))).body.notes.find((n: any) => n.note_id === noteId).attachments).toHaveLength(1);   // unchanged
    const att = r.body.note.attachments[0].attachment_id;
    const rm = await request(app).delete(`${base()}/${noteId}/attachments/${att}`).set(auth("a"));
    expect(rm.status).toBe(200);
    expect(rm.body.note.attachments).toHaveLength(0);
    expect((await request(app).delete(`${base()}/${noteId}/attachments/${att}`).set(auth("a"))).status).toBe(404);
    expect((await request(app).patch(`${base()}/${noteId}`).set(auth("a")).send({})).status).toBe(422);
  });

  it("pin keeps updated_at and puts the note first", T, async () => {
    const second = (await request(app).post(base()).set(auth("a")).send({ category: "follow_up", title: "Second" })).body.note;
    const before = (await request(app).get(base()).set(auth("a"))).body.notes;
    expect(before[0].note_id).toBe(second.note_id);                                     // newest first
    const pinned = await request(app).put(`${base()}/${noteId}/pin`).set(auth("a")).send({ pinned: true });
    expect(pinned.status).toBe(200);
    expect(pinned.body.note.is_pinned).toBe(true);
    expect(pinned.body.note.updated_at).toBe(before.find((n: any) => n.note_id === noteId).updated_at);
    expect((await request(app).get(base()).set(auth("a"))).body.notes[0].note_id).toBe(noteId);
  });

  it("player B can neither read nor change nor delete A's notes", T, async () => {
    const bList = (await request(app).get(base()).set(auth("b"))).body.notes;
    expect(bList).toEqual([]);
    for (const r of [request(app).patch(`${base()}/${noteId}`).set(auth("b")).send({ title: "hacked" }),
                     request(app).put(`${base()}/${noteId}/pin`).set(auth("b")).send({ pinned: false }),
                     request(app).post(`${base()}/${noteId}/attachments`).set(auth("b")).send(ref("person", "p1")),
                     request(app).delete(`${base()}/${noteId}`).set(auth("b"))])
      expect((await r).status).toBe(404);
    const mine = (await request(app).get(base()).set(auth("a"))).body.notes.find((n: any) => n.note_id === noteId);
    expect(mine).toMatchObject({ title: "Renamed", is_pinned: true });
  });

  it("A's note is not reachable through another case's URL either", T, async () => {
    expect((await request(app).patch(`${base("other")}/${noteId}`).set(auth("a")).send({ title: "x" })).status).toBe(404);
    expect((await request(app).get(base("other")).set(auth("a"))).body.notes).toEqual([]);
  });

  it("delete removes the note and its attachments", T, async () => {
    await request(app).post(`${base()}/${noteId}/attachments`).set(auth("a")).send(ref("person", "p1"));
    expect((await request(app).delete(`${base()}/${noteId}`).set(auth("a"))).status).toBe(204);
    expect(await prisma.note_attachments.count({ where: { note_id: BigInt(noteId) } })).toBe(0);
    expect((await request(app).delete(`${base()}/${noteId}`).set(auth("a"))).status).toBe(404);
  });
});
