import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { createFinding } from "../../src/services/finding.service.js";

/* The player's Investigation Timeline, on the Neon test branch: events belong to the token's player
   only, every event has a real visible source, a statement is always a claim, times are instants,
   and an event of a submitted conclusion cannot be deleted. Builds its own cases, deletes them at the end. */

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
const base = (caseKey = "case") => `/api/cases/${need(caseKey)}/timeline`;
const src = (kind: string, k: string) => ({ kind, ref_id: String(need(k)) });
const at = "2026-10-14T22:30:00+03:00";
const ev = (source: object, extra: object = {}) => ({ source, event_time: at, title: "Event", ...extra });
const post = (who: string, body: object, caseKey = "case") => request(app).post(base(caseKey)).set(auth(who)).send(body);
const progressOf = async (who: string) => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need("case"), user_id: need(who) } }, select: { progress_id: true },
})).progress_id;

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `tl_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }
  for (const k of ["case", "other"])
    ids[k] = (await prisma.cases.create({
      data: { case_number: `TEST-TL-${k}-${RUN}`, title: "Timeline", case_type: "theft", created_by: need("admin"), publish_status: "draft" },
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
    ids[k] = (await prisma.statements.create({ data: { case_id: c, person_id: need(p), statement_type: "suspect_initial", statement_text: text, is_hidden_initially: hidden }, select: { statement_id: true } })).statement_id;
  };
  await st("s1", "p1", "I was home.");
  await st("sHidden", "p1", `Later statement ${HID}`, true);
  await st("sOfHidden", "ph", `Statement ${HID}`);

  const evidence = async (k: string, code: string, title: string, extra: object = {}) => {
    ids[k] = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", code, title, ...extra }, select: { evidence_id: true } })).evidence_id;
  };
  await evidence("e1", "E-01", "Knife");
  await evidence("eHidden", "E-02", `Glove ${HID}`, { is_hidden_initially: true });
  await evidence("device", "E-03", "USB", { media_type: "digital" });
  ids.devClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  await evidence("eInDevice", "E-04", `File ${HID}`, { container_clue_id: need("devClue") });

  ids.r1 = (await prisma.police_reports.create({ data: { case_id: c, report_type: "initial", title: "First patrol", content: "Arrived 23:10" }, select: { report_id: true } })).report_id;
  ids.rHidden = (await prisma.police_reports.create({ data: { case_id: c, report_type: "lab", title: `Lab ${HID}`, content: "x", is_hidden_initially: true }, select: { report_id: true } })).report_id;
  ids.rOther = (await prisma.police_reports.create({ data: { case_id: need("other"), report_type: "initial", title: "Other", content: "x" }, select: { report_id: true } })).report_id;
  ids.o1 = (await prisma.police_observations.create({ data: { case_id: c, description: "Door open", location: "Hall" }, select: { observation_id: true } })).observation_id;
  ids.oHidden = (await prisma.police_observations.create({ data: { case_id: c, description: `Mud ${HID}`, is_hidden_initially: true }, select: { observation_id: true } })).observation_id;
  ids.rule = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: need("devClue"), unlock_report_id: need("rHidden") }, select: { rule_id: true } })).rule_id;

  await publishFixtures(need("case"), need("other"));   // filled as a draft, then published (v4.9)
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
  expect((await request(app).post(`/api/cases/${need("other")}/open`).set(auth("a"))).status).toBe(200);

  const finding = async (who: string, title: string) => (await createFinding({ progressId: await progressOf(who), caseId: c, title, description: null,
    mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual" })).evidenceId;
  ids.fA = await finding("a", "A finding");
  ids.fA2 = await finding("a", "A second finding");
  ids.fB = await finding("b", `B finding ${HID}`);
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [`TEST-TL-case-${RUN}`, `TEST-TL-other-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `tl_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("access and input", () => {
  it("401 / 403 / 404 / 422 like the other player routes", T, async () => {
    expect((await request(app).get(base())).status).toBe(401);
    expect((await request(app).get(base()).set(auth("c"))).status).toBe(403);
    expect((await request(app).get(`/api/cases/999999999999/timeline`).set(auth("a"))).status).toBe(404);
    expect((await request(app).get(`/api/cases/abc/timeline`).set(auth("a"))).status).toBe(422);
  });

  it("never accepts progress_id, an event without a source, or a message source (not built yet)", T, async () => {
    expect((await post("a", { ...ev(src("evidence", "e1")), progress_id: String(await progressOf("b")) })).status).toBe(422);
    expect((await post("a", { event_time: at, title: "Free event" })).status).toBe(422);
    expect((await post("a", ev({ kind: "message", ref_id: "1" }))).status).toBe(422);
    expect(await prisma.timeline_events.count({ where: { progress_id: await progressOf("b") } })).toBe(0);
  });

  it("checks the times: offset required, range needs an end after the start, exact/approx have no end", T, async () => {
    const e = src("evidence", "e1");
    for (const extra of [{ event_time: "2026-10-14T22:30" }, { time_precision: "range" }, { time_precision: "range", event_time_end: "2026-10-14T21:00:00+03:00" },
                         { time_precision: "exact", event_time_end: "2026-10-14T23:00:00+03:00" }, { time_precision: "sometime" }])
      expect((await post("a", ev(e, extra))).status, JSON.stringify(extra)).toBe(422);
  });
});

describe("events", () => {
  let fromEvidence: any;
  let fromStatement: any;

  it("creates events from every visible source kind", T, async () => {
    fromEvidence = (await post("a", ev(src("evidence", "e1"), { title: "Knife found", time_precision: "approx" }))).body.event;
    expect(fromEvidence).toMatchObject({ title: "Knife found", claim_status: "documented", time_precision: "approx", event_time: "2026-10-14T19:30:00.000Z",
                                         source: { kind: "evidence", ref_id: String(need("e1")), title: "E-01: Knife" } });
    const finding = await post("a", ev(src("evidence", "fA"), { title: "From my finding", claim_status: "claim" }));
    expect(finding.status).toBe(201);
    expect(finding.body.event.source.title).toBe("F-001: A finding");
    const report = await post("a", ev(src("report", "r1"), { title: "Patrol arrives", event_time: "2026-10-14T23:10:00+03:00",
      time_precision: "range", event_time_end: "2026-10-14T23:40:00+03:00" }));
    expect(report.status).toBe(201);
    expect(report.body.event).toMatchObject({ time_precision: "range", event_time_end: "2026-10-14T20:40:00.000Z", source: { title: "Report: First patrol" } });
    expect((await post("a", ev(src("observation", "o1"), { title: "Door" }))).body.event.source.title).toBe("Observation: Hall: Door open");
  });

  it("a statement is always a claim and links its author", T, async () => {
    const r = await post("a", ev(src("statement", "s1"), { title: "Says he was home", event_time: "2026-10-14T21:00:00+03:00" }));
    expect(r.status).toBe(201);
    fromStatement = r.body.event;
    expect(fromStatement).toMatchObject({ claim_status: "claim", linked_person: { person_id: String(need("p1")), full_name: "Visible Person" } });
    const doc = await post("a", ev(src("statement", "s1"), { claim_status: "documented" }));
    expect(doc.status).toBe(422);
    expect(doc.body.error?.code ?? doc.body.code).toBe("STATEMENT_IS_CLAIM");
    expect((await request(app).patch(`${base()}/${fromStatement.event_id}`).set(auth("a")).send({ claim_status: "documented" })).status).toBe(422);
  });

  it("refuses (404) any source or person not visible to this player", T, async () => {
    for (const [kind, k] of [["evidence", "eHidden"], ["evidence", "eInDevice"], ["evidence", "fB"], ["statement", "sHidden"], ["statement", "sOfHidden"],
                             ["report", "rHidden"], ["report", "rOther"], ["observation", "oHidden"]] as const) {
      const r = await post("a", ev(src(kind, k)));
      expect(r.status, `${kind} ${k}`).toBe(404);
      expect(r.body.error?.code ?? r.body.code, `${kind} ${k}`).toBe("SOURCE_NOT_FOUND");
    }
    expect((await post("a", ev({ kind: "report", ref_id: "999999999999" }))).status).toBe(404);
    for (const k of ["ph", "pOther"]) {
      expect((await post("a", ev(src("evidence", "e1"), { linked_person_id: String(need(k)) }))).status, k).toBe(404);
      expect((await request(app).patch(`${base()}/${fromEvidence.event_id}`).set(auth("a")).send({ linked_person_id: String(need(k)) })).status, k).toBe(404);
    }
    expect(JSON.stringify((await request(app).get(base()).set(auth("a"))).body)).not.toContain(HID);
  });

  it("a hidden source can be used once it is unlocked for this player, not for another", T, async () => {
    await prisma.progress_unlocks.create({ data: { progress_id: await progressOf("a"), rule_id: need("rule") } });
    expect((await post("a", ev(src("report", "rHidden"), { title: "Lab result" }))).status).toBe(201);
    expect((await post("b", ev(src("report", "rHidden")))).status).toBe(404);
  });

  it("lists events in time order; the source never changes on update", T, async () => {
    const list = (await request(app).get(base()).set(auth("a"))).body.events;
    const times = list.map((e: any) => e.event_time);
    expect(times).toEqual([...times].sort());
    expect((await request(app).patch(`${base()}/${fromEvidence.event_id}`).set(auth("a")).send({ source: src("report", "r1") })).status).toBe(422);
    const r = await request(app).patch(`${base()}/${fromEvidence.event_id}`).set(auth("a"))
      .send({ title: "Knife found (kitchen)", time_precision: "range", event_time_end: "2026-10-14T23:00:00+03:00", linked_person_id: String(need("p1")) });
    expect(r.status).toBe(200);
    expect(r.body.event).toMatchObject({ title: "Knife found (kitchen)", time_precision: "range", linked_person: { full_name: "Visible Person" }, source: { kind: "evidence" } });
    // back to exact: the end is dropped
    expect((await request(app).patch(`${base()}/${fromEvidence.event_id}`).set(auth("a")).send({ time_precision: "exact" })).body.event.event_time_end).toBeNull();
    // range needs an end
    expect((await request(app).patch(`${base()}/${fromEvidence.event_id}`).set(auth("a")).send({ time_precision: "range" })).status).toBe(422);
  });
});

describe("conflicts", () => {
  it("marks a potential conflict once per pair, in either order; refuses one event twice", T, async () => {
    const [x, y] = (await request(app).get(base()).set(auth("a"))).body.events.map((e: any) => e.event_id);
    const r1 = await request(app).post(`${base()}/conflicts`).set(auth("a")).send({ event_a_id: y, event_b_id: x, note: "Times do not match" });
    expect(r1.status).toBe(201);
    expect(BigInt(r1.body.conflict.event_a_id) < BigInt(r1.body.conflict.event_b_id)).toBe(true);
    const r2 = await request(app).post(`${base()}/conflicts`).set(auth("a")).send({ event_a_id: x, event_b_id: y });
    expect(r2.status).toBe(200);
    expect(r2.body.conflict.conflict_id).toBe(r1.body.conflict.conflict_id);
    expect((await request(app).post(`${base()}/conflicts`).set(auth("a")).send({ event_a_id: x, event_b_id: x })).status).toBe(422);
    expect((await request(app).get(base()).set(auth("a"))).body.conflicts).toHaveLength(1);
  });
});

describe("another player", () => {
  it("B can neither see nor change nor delete A's events and conflicts, nor mix them with his own", T, async () => {
    const a = (await request(app).get(base()).set(auth("a"))).body;
    const target = a.events[0].event_id;
    expect((await request(app).get(base()).set(auth("b"))).body).toEqual({ events: [], conflicts: [] });
    expect((await request(app).patch(`${base()}/${target}`).set(auth("b")).send({ title: "hacked" })).status).toBe(404);
    expect((await request(app).delete(`${base()}/${target}`).set(auth("b"))).status).toBe(404);
    expect((await request(app).delete(`${base()}/conflicts/${a.conflicts[0].conflict_id}`).set(auth("b"))).status).toBe(404);
    const own = (await post("b", ev(src("evidence", "e1"), { title: "B event" }))).body.event.event_id;
    expect((await request(app).post(`${base()}/conflicts`).set(auth("b")).send({ event_a_id: own, event_b_id: target })).status).toBe(404);
    expect((await request(app).get(base()).set(auth("a"))).body.events[0].title).toBe(a.events[0].title);
  });

  it("A's event is not reachable through another case's URL", T, async () => {
    const target = (await request(app).get(base()).set(auth("a"))).body.events[0].event_id;
    expect((await request(app).patch(`${base("other")}/${target}`).set(auth("a")).send({ title: "x" })).status).toBe(404);
    expect((await request(app).get(base("other")).set(auth("a"))).body.events).toEqual([]);
  });
});

describe("delete", () => {
  it("an event of a submitted final conclusion is 409; other events delete with their conflicts and note attachments", T, async () => {
    const pa = await progressOf("a");
    const events = (await request(app).get(base()).set(auth("a"))).body.events;
    const locked = BigInt(events[0].event_id);
    const free = events[1].event_id;

    const concl = await prisma.final_conclusions.create({ data: { progress_id: pa, reasoning_text: "Because." }, select: { conclusion_id: true } });
    await prisma.conclusion_people.create({ data: { conclusion_id: concl.conclusion_id, person_id: need("p1") } });
    await prisma.conclusion_findings.createMany({ data: [{ conclusion_id: concl.conclusion_id, finding_id: need("fA") }, { conclusion_id: concl.conclusion_id, finding_id: need("fA2") }] });
    await prisma.conclusion_events.create({ data: { conclusion_id: concl.conclusion_id, event_id: locked, order_index: 1 } });
    await prisma.final_conclusions.update({ where: { conclusion_id: concl.conclusion_id }, data: { submitted_at: new Date() } });

    const r = await request(app).delete(`${base()}/${locked}`).set(auth("a"));
    expect(r.status).toBe(409);
    expect(r.body.error?.code ?? r.body.code).toBe("EVENT_IN_SUBMITTED_CONCLUSION");
    expect(await prisma.timeline_events.count({ where: { event_id: locked } })).toBe(1);
    expect(await prisma.conclusion_events.count({ where: { event_id: locked } })).toBe(1);
    expect((await request(app).get(base()).set(auth("a"))).body.events[0].in_submitted_conclusion).toBe(true);

    const note = (await request(app).post(`/api/cases/${need("case")}/notes`).set(auth("a"))
      .send({ category: "question", title: "Check", attachments: [{ kind: "timeline_event", ref_id: free }] })).body.note;
    expect(note.attachments).toHaveLength(1);
    expect((await request(app).delete(`${base()}/${free}`).set(auth("a"))).status).toBe(204);
    expect(await prisma.timeline_conflicts.count({ where: { OR: [{ event_a_id: BigInt(free) }, { event_b_id: BigInt(free) }] } })).toBe(0);
    expect(await prisma.note_attachments.count({ where: { timeline_event_id: BigInt(free) } })).toBe(0);
    expect((await request(app).delete(`${base()}/${free}`).set(auth("a"))).status).toBe(404);
  });
});
