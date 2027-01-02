import sharp from "sharp";
import { removeStoredFile, saveFile } from "../../src/services/storage.service.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { env } from "../../src/config/env.js";
import { prisma } from "../../src/lib/prisma.js";
import { createFinding } from "../../src/services/finding.service.js";
import { kindOfVerb } from "../../src/services/finale/relations.js";
import { signToken } from "../../src/utils/jwt.js";
import { makeCaseReachable, publishFixtures, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";

/* FINAL RECKONING through the API, on the Neon test branch: draft, stage, confrontation, submit, result, voice.
   Four different cases: "hall" (two culprits, QD-007), "press" (one culprit, 5 events, 3 relationships, QD-002),
   "bakery" (one culprit whose sheet has the words of a confession, the example) and "empty" (no solution).
   They are imported from Word like real cases, published, played by temporary users, and deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const PREFIX = `TEST-FIN-${RUN}`;
const START = new Date(Date.now() - 60 * 60_000);
const T = { timeout: 120_000 };
const FILES = { hall: "cases/QD-007_The_Wedding_Hall.docx", press: "fixtures/QD-002_The_Olive_Press.docx", bakery: "template/QADIYA_Case_Example.docx" };
type CaseKey = keyof typeof FILES | "empty" | "lab";

const users: Record<string, { id: bigint; token: string }> = {};
const cases = {} as Record<CaseKey, bigint>;
let others = "";                                                 // a digest of every case that is not ours
const savedKey = env.GEMINI_API_KEY;

const auth = (who: string) => ({ Authorization: `Bearer ${users[who].token}` });
const url = (c: CaseKey, path = "") => `/api/cases/${cases[c]}/conclusion${path}`;
const get = (who: string, c: CaseKey, path = "") => request(app).get(url(c, path)).set(auth(who));
const put = (who: string, c: CaseKey, body: object) => request(app).put(url(c)).set(auth(who)).send(body);
const post = (who: string, c: CaseKey, path: string, body: object) => request(app).post(url(c, path)).set(auth(who)).send(body);
const submit = (who: string, c: CaseKey) => post(who, c, "/submit", { confirm: true });
const code = (r: { body: any }) => r.body.error?.code;

async function addUser(who: string, role: "admin" | "investigator" = "investigator") {
  const name = `fin_${RUN.toLowerCase()}_${who}`;
  const u = await prisma.users.create({ data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() }, select: { user_id: true } });
  users[who] = { id: u.user_id, token: signToken({ sub: String(u.user_id), role }) };
}
const progressOf = async (who: string, c: CaseKey) => prisma.case_progress.findUniqueOrThrow({ where: { case_id_user_id: { case_id: cases[c], user_id: users[who].id } } });

async function digestOfOthers() {
  // cases and users of the other test files come and go while this one runs: only what was there before counts
  const old = await prisma.cases.findMany({ where: { created_at: { lt: START } }, select: { case_id: true } });
  expect(old.length).toBeGreaterThan(0);
  const where = { case_id: { in: old.map((c) => c.case_id) } }, player = { users_case_progress_user_idTousers: { created_at: { lt: START } } };
  const rows = await Promise.all([
    prisma.cases.findMany({ where, orderBy: { case_id: "asc" } }), prisma.persons.findMany({ where, orderBy: { person_id: "asc" } }),
    prisma.clues.findMany({ where, orderBy: { clue_id: "asc" } }), prisma.case_solutions.findMany({ where, orderBy: { case_id: "asc" } }),
    prisma.solution_clues.findMany({ where, orderBy: [{ case_id: "asc" }, { clue_id: "asc" }] }), prisma.solution_timeline.findMany({ where, orderBy: { sol_event_id: "asc" } }),
    prisma.evidence_items.findMany({ where: { ...where, origin_type: "police" }, orderBy: { evidence_id: "asc" } }), prisma.case_progress.findMany({ where: { ...where, ...player }, orderBy: { progress_id: "asc" } }),
    prisma.final_conclusions.findMany({ where: { case_progress: { ...where, ...player } }, orderBy: { conclusion_id: "asc" } }),
  ]);
  return createHash("sha256").update(JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v))).digest("hex");
}

/* ---- what a player collects before the finale, built with the real services and endpoints ---- */
const solutionOf = (c: CaseKey) => prisma.case_solutions.findUniqueOrThrow({
  where: { case_id: cases[c] },
  include: {
    solution_culprits: true, solution_clues: { include: { clues: true }, orderBy: { clue_id: "asc" } },
    solution_timeline: { orderBy: { seq: "asc" } }, solution_relationships: { orderBy: { sol_rel_id: "asc" } },
  },
});
const personsOf = (c: CaseKey) => prisma.persons.findMany({ where: { case_id: cases[c] }, orderBy: { person_id: "asc" } });

async function finding(who: string, c: CaseKey, clueId: bigint | null, title = "A finding", srcEvidenceId?: bigint) {
  const p = await progressOf(who, c);
  const f = await createFinding({ progressId: p.progress_id, caseId: cases[c], title, description: null, mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual", ...(clueId ? { clueId } : {}), ...(srcEvidenceId ? { srcEvidenceId } : {}) } as never);
  return String((f as { evidenceId: bigint }).evidenceId);
}

/** saves the best draft the case allows; each test then changes one thing */
async function perfectDraft(who: string, c: CaseKey) {
  expect([200, 201]).toContain((await request(app).post(`/api/cases/${cases[c]}/open`).set(auth(who))).status);
  const sol = await solutionOf(c), persons = await personsOf(c);
  const clues = [...sol.solution_clues.filter((x) => x.importance === "critical"), ...sol.solution_clues.filter((x) => x.importance === "supporting")].slice(0, 5);
  // first the clue that opens every hidden record of the case (makeCaseReachable), like a player who searched it all
  await finding(who, c, (await prisma.clues.findFirstOrThrow({ where: { case_id: cases[c], code: "CL-TEST-KEY" } })).clue_id);
  const findings: string[] = [];
  const byClue = new Map<string, string>();
  for (const cl of clues) { const f = await finding(who, c, cl.clue_id, cl.clues.title); findings.push(f); byClue.set(String(cl.clue_id), f); }

  // the police exhibits have to be readable to be the source of an event
  const { peopleOfEvent } = await import("../../src/services/finale/solution.js");
  const named = persons.map((p) => ({ id: String(p.person_id), name: p.full_name }));
  const progress = await progressOf(who, c);
  const events: string[] = [];
  for (const t of sol.solution_timeline) {
    const e = await prisma.timeline_events.create({
      data: {
        progress_id: progress.progress_id, title: `My account ${t.seq}`, event_time: t.occurred_at!, time_precision: "exact", claim_status: t.match_statement_id ? "claim" : "documented",   // a statement is always a claim
        linked_person_id: peopleOfEvent(t.title, named)[0] ? BigInt(peopleOfEvent(t.title, named)[0]) : null,
        ...(t.match_evidence_id ? { src_evidence_id: t.match_evidence_id } : t.match_statement_id ? { src_statement_id: t.match_statement_id } : { src_evidence_id: BigInt(findings[0]) }),
      } as never, select: { event_id: true },
    });
    events.push(String(e.event_id));
  }
  const board = `/api/cases/${cases[c]}/board`;
  const node = async (kind: string, ref: bigint | string) => {
    const r = await request(app).post(`${board}/nodes`).set(auth(who)).send({ kind, ref_id: String(ref) });
    expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
    return r.body.node.node_id as string;
  };
  const connections: string[] = [];
  for (const r of sol.solution_relationships) {
    const end = async (p: bigint | null, clue: bigint | null) => (p ? node("person", p) : node("evidence", byClue.get(String(clue)) ?? await finding(who, c, clue)));
    const k = await request(app).post(`${board}/connections`).set(auth(who)).send({ from_node_id: await end(r.from_person_id, r.from_clue_id), to_node_id: await end(r.to_person_id, r.to_clue_id), relation_type: "custom", custom_label: r.relation_type });
    expect([200, 201], JSON.stringify(k.body)).toContain(k.status);
    // the board keeps one connection per pair: "poisoned" and "owed money to" between the same two are one choice
    const cid = String((k.body.connection ?? k.body).connection_id);
    if (!connections.includes(cid)) connections.push(cid);
  }
  const culprits = sol.solution_culprits.map((x) => String(x.person_id));
  const r = await put(who, c, { accused_ids: culprits, finding_ids: findings, event_ids: events, connection_ids: connections, reasoning_text: "Because of the evidence.", scene: "seal" });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const innocent = persons.filter((p) => !culprits.includes(String(p.person_id)) && p.person_role !== "victim").map((p) => String(p.person_id));
  return { sol, persons, culprits, innocent, findings, events, connections };
}

beforeAll(async () => {
  env.GEMINI_API_KEY = undefined as never;                       // never a paid call from a test
  others = await digestOfOthers();
  await addUser("admin", "admin");
  for (const k of Object.keys(FILES) as (keyof typeof FILES)[]) {
    const read = await request(app).post("/api/admin/cases/import/preview").set(auth("admin")).attach("file", readFileSync(`tests/importer/${FILES[k]}`), "case.docx");
    expect(read.status, k).toBe(200);
    read.body.extraction.case.case_number = `${PREFIX}-${k}`;
    const r = await commitConfirmed(app, users.admin.token, read.body.original, read.body.extraction);
    expect(r.status, JSON.stringify(r.body).slice(0, 500)).toBe(201);
    cases[k] = BigInt(r.body.caseId);
    await makeCaseReachable(cases[k]);
  }
  cases.empty = (await prisma.cases.create({ data: { case_number: `${PREFIX}-empty`, title: "The Unfinished File", case_type: "theft", created_by: users.admin.id, publish_status: "draft" }, select: { case_id: true } })).case_id;
  await prisma.persons.create({ data: { case_id: cases.empty, full_name: "Someone Here", person_role: "suspect" } });
  await publishFixtures(...Object.values(cases));
}, 300_000);

afterAll(async () => {
  env.GEMINI_API_KEY = savedKey;
  await purgeTestCases({ prefix: PREFIX });
  await prisma.users.deleteMany({ where: { username: { startsWith: `fin_${RUN.toLowerCase()}_` } } });
}, 120_000);

describe.concurrent("access", () => {
  it("401 without a token, 403 before the case is opened, 404 for no case, 422 for a bad body", T, async () => {
    await addUser("new");
    for (const p of ["", "/stage", "/result"]) {
      expect((await request(app).get(url("hall", p))).status).toBe(401);
      expect(code(await get("new", "hall", p)), p).toBe("CASE_NOT_STARTED");
    }
    for (const [p, b] of [["/submit", { confirm: true }], ["/voice", { line_id: "seal:1" }], ["/confront", { person_id: "1", claim_key: "alibi", finding_id: "1" }]] as const)
      expect(code(await post("new", "hall", p, b)), p).toBe("CASE_NOT_STARTED");
    expect((await request(app).get("/api/cases/999999999999/conclusion").set(auth("new"))).status).toBe(404);
    await request(app).post(`/api/cases/${cases.hall}/open`).set(auth("new"));
    for (const b of [{}, { progress_id: "1" }, { overall_score: 100 }, { confrontations: [] }, { scene: "truth" }, { accused_ids: ["1", "1"] }, { finding_ids: ["1", "2", "3", "4", "5", "6"] }])
      expect((await put("new", "hall", b)).status, JSON.stringify(b)).toBe(422);
    expect((await post("new", "hall", "/submit", {})).status).toBe(422);
    expect((await post("new", "hall", "/voice", { line_id: "seal:1", text: "say this" })).status).toBe(422);
    expect(code(await submit("new", "hall"))).toBe("NOTHING_TO_SUBMIT");
    expect((await get("new", "hall")).body).toMatchObject({ status: "draft", saved: false, accused_ids: [], scene: "gathering" });
  });
});

describe.concurrent("a correct accusation", () => {
  it("two culprits (hall): full marks, everything saved, the same result after a new login, and sealed for ever", T, async () => {
    await addUser("ace");
    const d = await perfectDraft("ace", "hall");
    expect(d.culprits.length).toBe(2);
    const r = await submit("ace", "hall");
    expect(r.status, JSON.stringify(r.body).slice(0, 600)).toBe(201);
    expect(r.body.scores).toEqual({ overall: 100, people: 100, evidence: 100, timeline: 100, relationships: 100, efficiency: 100 });
    expect(r.body).toMatchObject({ outcome: "success", reasons: [], ceiling: null, reasoning_text: "Because of the evidence.", narrative: d.sol.solution_narrative });
    expect(r.body.accused).toMatchObject({ innocent: [], missed: [] });
    expect(r.body.weights.people).toBe(d.sol.w_people.toNumber());

    const row = await prisma.final_conclusions.findUniqueOrThrow({ where: { progress_id: (await progressOf("ace", "hall")).progress_id }, include: { conclusion_people: true, conclusion_findings: true, conclusion_events: true } });
    expect([row.overall_score!.toNumber(), row.conclusion_people.length, row.conclusion_findings.length, row.conclusion_events.length]).toEqual([100, 2, d.findings.length, d.events.length]);
    expect(await progressOf("ace", "hall")).toMatchObject({ status: "submitted", completed_at: row.submitted_at });

    users.ace.token = signToken({ sub: String(users.ace.id), role: "investigator" });
    expect((await get("ace", "hall", "/result")).body).toEqual(r.body);
    expect((await get("ace", "hall")).body).toMatchObject({ status: "submitted" });

    // sealed: every way to change it is refused and nothing moves
    for (const b of [{ accused_ids: [d.innocent[0]] }, { reasoning_text: "changed" }, { scene: "gathering" }, { finding_ids: [] }, { event_ids: [] }])
      expect(code(await put("ace", "hall", b))).toBe("CONCLUSION_SUBMITTED");
    expect(code(await post("ace", "hall", "/confront", { person_id: d.culprits[0], claim_key: "alibi", finding_id: d.findings[0] }))).toBe("CONCLUSION_SUBMITTED");
    expect(code(await get("ace", "hall", "/stage"))).toBe("CONCLUSION_SUBMITTED");
    expect((await request(app).delete(`/api/cases/${cases.hall}/timeline/events/${d.events[0]}`).set(auth("ace"))).status).not.toBe(200);
    // playing on (points, board) does not change what was scored
    await prisma.case_progress.update({ where: { progress_id: row.progress_id }, data: { points_remaining: 1 } });
    await request(app).delete(`/api/cases/${cases.hall}/board/connections/${d.connections[0]}`).set(auth("ace"));
    const again = await submit("ace", "hall");
    expect(again.status).toBe(200);
    expect(again.body).toEqual(r.body);
    expect(await prisma.final_conclusions.findUniqueOrThrow({ where: { conclusion_id: row.conclusion_id }, include: { conclusion_people: true, conclusion_findings: true, conclusion_events: true } })).toEqual(row);
  });

  it("one culprit (press) is a full mark too, with exhibits as ends of relationships", T, async () => {
    await addUser("press1");
    const d = await perfectDraft("press1", "press");
    expect(d.sol.solution_relationships.every((r) => kindOfVerb(r.relation_type))).toBe(true);
    const r = await submit("press1", "press");
    expect(r.body.scores, JSON.stringify([r.body.timeline, r.body.relationships])).toEqual({ overall: 100, people: 100, evidence: 100, timeline: 100, relationships: 100, efficiency: 100 });
    // its file has no words of a confession: nobody confesses, and the narrator tells the truth
    const said = (start: string) => r.body.lines.some((l: any) => l.line_id.startsWith(start));
    expect([r.body.confession_shown, said("confession:"), said("truth:1")]).toEqual([false, false, true]);
  });

  it("the culprit confesses only in the words of the case file (bakery)", T, async () => {
    await addUser("bake1");
    const d = await perfectDraft("bake1", "bakery");
    const facts = await prisma.character_knowledge.findMany({ where: { person_id: BigInt(d.culprits[0]), disclosure: { in: ["never", "on_confront"] }, is_truthful: true } });
    expect(facts.some((f) => f.disclosure === "never")).toBe(true);
    const r = await submit("bake1", "bakery");
    const said = r.body.lines.filter((l: any) => l.line_id.startsWith("confession:"));
    expect([r.body.outcome, r.body.confession_shown, said.length > 0]).toEqual(["success", true, true]);
    for (const l of said) expect(facts.map((f) => f.fact_text)).toContain(l.text);
  });
});

describe.concurrent("other accusations", () => {
  it("wrong person: at most 40, no confession, and the truth is told", T, async () => {
    await addUser("wrong");
    const d = await perfectDraft("wrong", "bakery");
    await put("wrong", "bakery", { accused_ids: [d.innocent[0]] });
    const r = await submit("wrong", "bakery");
    expect(r.body).toMatchObject({ outcome: "wrong", ceiling: 40, confession_shown: false });
    expect(r.body.scores).toMatchObject({ overall: 40, people: 0, efficiency: 0 });
    expect(r.body.accused.missed.map((p: any) => p.person_id)).toEqual(d.culprits);
  });

  it("the right person with little evidence is partial", T, async () => {
    await addUser("weak");
    const d = await perfectDraft("weak", "press");
    const none = [await finding("weak", "press", null), await finding("weak", "press", null)];
    await put("weak", "press", { finding_ids: none, event_ids: [], connection_ids: [] });
    const r = await submit("weak", "press");
    expect(r.body).toMatchObject({ outcome: "partial", reasons: ["weak_evidence", "weak_timeline"] });
    // what the player did not collect is missed, not excused: excused is only what the case gives no way to reach
    const wanted = d.sol.solution_clues.filter((c) => c.importance !== "red_herring");
    expect(r.body.evidence.missed.filter((c: any) => c.importance === "critical").length).toBe(wanted.filter((c) => c.importance === "critical").length);
    expect(r.body.evidence.missed.length + r.body.evidence.not_collectable.length).toBe(wanted.length);
    expect(r.body.scores).toMatchObject({ people: 100, evidence: 0, timeline: 0, relationships: 0 });
    const w = d.sol;
    expect(r.body.scores.overall).toBeCloseTo((w.w_people.toNumber() + w.w_efficiency.toNumber()) * 100, 1);
  });

  it("one culprit with an innocent, and one of the two culprits alone", T, async () => {
    await addUser("mixed"); await addUser("half");
    const d = await perfectDraft("mixed", "hall");
    await put("mixed", "hall", { accused_ids: [d.culprits[0], d.innocent[0]] });
    expect((await submit("mixed", "hall")).body).toMatchObject({ outcome: "partial", reasons: ["missing_culprit", "innocent_accused"], scores: { people: 33.33 } });
    const h = await perfectDraft("half", "hall");
    await put("half", "hall", { accused_ids: [h.culprits[1]] });
    expect((await submit("half", "hall")).body).toMatchObject({ outcome: "partial", reasons: ["missing_culprit"], scores: { people: 50 } });
  });

  it("a clue only the Forensic Lab gives: saved from the comparison it is evidence, left out it is missed", T, async () => {
    const c = (await prisma.cases.create({ data: { case_number: `${PREFIX}-lab`, title: "The Glove", case_type: "theft", created_by: users.admin.id, publish_status: "draft" }, select: { case_id: true } })).case_id;
    cases.lab = c;
    const thief = (await prisma.persons.create({ data: { case_id: c, full_name: "Nader Odeh", person_role: "suspect" }, select: { person_id: true } })).person_id;
    const image = (code: string, title: string) => prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code, title, file_url: `/media/${code}.jpg` }, select: { evidence_id: true } });
    const [a, b] = [(await image("E-01", "Glove")).evidence_id, (await image("E-02", "Camera frame")).evidence_id];
    const region = (evidence_id: bigint, clue_id?: bigint) => prisma.image_regions.create({ data: { case_id: c, evidence_id, region_type: "object", x: 0.1, y: 0.1, w: 0.2, h: 0.2, ...(clue_id ? { clue_id } : {}) }, select: { region_id: true } });
    const clue = async (code: string, title: string) => (await prisma.clues.create({ data: { case_id: c, code, title }, select: { clue_id: true } })).clue_id;
    const [torn, match] = [await clue("CL-TORN", "The glove is torn"), await clue("CL-MATCH", "The same glove is on the camera")];
    await region(a, torn);
    const rule = await prisma.comparison_rules.create({ data: { case_id: c, region_a_id: (await region(a)).region_id, region_b_id: (await region(b)).region_id, result_clue_id: match } });
    await prisma.case_solutions.create({ data: { case_id: c, solution_narrative: "Nader Odeh wore the glove.", solution_culprits: { create: { person_id: thief } }, solution_clues: { create: [{ clue_id: torn, importance: "critical" }, { clue_id: match, importance: "critical" }] } } as never });
    await publishFixtures(c);

    const crop = await saveFile(await sharp({ create: { width: 40, height: 40, channels: 3, background: "#884422" } }).png().toBuffer(), "crops", "png");
    const stored = [crop];
    for (const [who, withLab] of [["lab1", true], ["lab2", false]] as const) {
      await addUser(who);
      await request(app).post(`/api/cases/${c}/open`).set(auth(who));
      const box = { a_x: 0.1, a_y: 0.1, a_w: 0.2, a_h: 0.2, b_x: 0.1, b_y: 0.1, b_w: 0.2, b_h: 0.2 };
      const k = await prisma.lab_comparisons.create({ data: { progress_id: (await progressOf(who, "lab")).progress_id, a_evidence_id: a, b_evidence_id: b, ...box, a_crop_url: crop, b_crop_url: crop, similarity_score: 0.9, similarities: [], differences: [], matched_rule_id: rule.rule_id } as never });
      const saved = await request(app).post(`/api/cases/${c}/lab/comparisons/${k.comparison_id}/finding`).set(auth(who));
      expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
      const file = await prisma.findings.findUniqueOrThrow({ where: { evidence_id: BigInt(saved.body.finding_id) }, select: { crop_url: true } });
      if (file.crop_url) stored.push(file.crop_url);
      const r = await put(who, "lab", { accused_ids: [String(thief)], finding_ids: [await finding(who, "lab", torn), withLab ? saved.body.finding_id : await finding(who, "lab", null, "Something else")] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const end = (await submit(who, "lab")).body;
      if (withLab) expect([end.outcome, end.scores.evidence, end.evidence.missed]).toEqual(["success", 100, []]);
      else {
        expect(end.scores.evidence).toBeLessThan(100);
        expect(end.evidence.missed).toEqual([{ title: "The same glove is on the camera", importance: "critical" }]);
        expect(end.evidence.not_collectable).toEqual([]);              // the player could have made the comparison
      }
    }
    for (const f of stored) await removeStoredFile(f).catch(() => undefined);
  });

  it("the same clue twice counts once, a red herring costs 20", T, async () => {
    await addUser("dup");
    const d = await perfectDraft("dup", "press");
    // once from its region, once as a whole file of the same exhibit (saving a file keeps no clue, only its source)
    const one = d.sol.solution_clues.find((c) => c.importance === "critical" && c.clues.evidence_id)!;
    const twice = [await finding("dup", "press", one.clue_id), await finding("dup", "press", null, "The file", one.clues.evidence_id!)];
    await put("dup", "press", { finding_ids: twice });
    const r = await submit("dup", "press");
    expect(r.body.evidence.chosen.map((f: any) => f.verdict).sort()).toEqual(["critical", "duplicate"]);

    await addUser("herring");
    const red = (await solutionOf("bakery")).solution_clues.find((c) => c.importance === "red_herring") ?? (await solutionOf("press")).solution_clues.find((c) => c.importance === "red_herring");
    expect(red, "a sample case with a red herring").toBeTruthy();
    const where = red!.case_id === cases.bakery ? "bakery" : "press";
    const h = await perfectDraft("herring", where);
    await put("herring", where, { finding_ids: [...h.findings.slice(0, 4), await finding("herring", where, red!.clue_id)] });
    const x = await submit("herring", where);
    expect(x.body.evidence.chosen.filter((f: any) => f.verdict === "red_herring").length).toBe(1);
    expect(x.body.scores.evidence).toBeLessThanOrEqual(80);
  });

  it("the right events in the wrong order lose the order only", T, async () => {
    await addUser("order");
    const d = await perfectDraft("order", "press");
    await put("order", "press", { event_ids: [...d.events].reverse() });
    const r = await submit("order", "press");
    expect(r.body.timeline).toMatchObject({ order_score: 0 });
    expect(r.body.timeline.truth.every((t: any) => t.matched_event_id)).toBe(true);
    expect(r.body.scores).toMatchObject({ timeline: 75, people: 100 });
  });

  it("the right two people with the wrong type is half", T, async () => {
    await addUser("rel");
    const d = await perfectDraft("rel", "hall");
    await prisma.board_connections.updateMany({ where: { connection_id: { in: d.connections.map(BigInt) } }, data: { relation_type: "related_to", custom_label: null } });
    expect((await submit("rel", "hall")).body.scores.relationships).toBe(50);
  });

  it("a case with no solution cannot be concluded, and the draft stays", T, async () => {
    await addUser("nosol");
    await request(app).post(`/api/cases/${cases.empty}/open`).set(auth("nosol"));
    const p = (await personsOf("empty"))[0].person_id;
    await put("nosol", "empty", { accused_ids: [String(p)], finding_ids: [await finding("nosol", "empty", null), await finding("nosol", "empty", null)] });
    expect((await get("nosol", "empty", "/stage")).body.can_be_concluded).toBe(false);
    expect(code(await submit("nosol", "empty"))).toBe("CASE_HAS_NO_SOLUTION");
    expect((await get("nosol", "empty")).body).toMatchObject({ status: "draft", accused_ids: [String(p)] });
  });
});

describe.concurrent("the draft", () => {
  it("the page may draw the case's pictures on its big screen: /media and /uploads answer with CORS", T, async () => {
    const origin = env.CORS_ORIGINS.split(",")[0].trim();
    for (const dir of ["media", "uploads"]) expect((await request(app).get(`/${dir}/none.jpg`).set("Origin", origin)).headers["access-control-allow-origin"], dir).toBe(origin);
    expect((await request(app).get("/media/none.jpg").set("Origin", "https://elsewhere.example")).headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("saves and restores every part, field by field, and keeps the order of the events", T, async () => {
    await addUser("save");
    const d = await perfectDraft("save", "bakery");
    const events = [...d.events].reverse();
    await put("save", "bakery", { event_ids: events, scene: "reconstruction" });
    const claims = (await get("save", "bakery", "/stage")).body.claims[d.culprits[0]];
    expect(claims.length).toBeGreaterThan(0);
    const c = await post("save", "bakery", "/confront", { person_id: d.culprits[0], claim_key: claims[0].claim_key, finding_id: d.findings[0] });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    users.save.token = signToken({ sub: String(users.save.id), role: "investigator" });
    const back = (await get("save", "bakery")).body;
    expect(back).toMatchObject({ status: "draft", saved: true, scene: "reconstruction", reasoning_text: "Because of the evidence.", accused_ids: d.culprits, event_ids: events, connection_ids: d.connections });
    expect([...back.finding_ids].sort()).toEqual([...d.findings].sort());
    expect(back.confrontations).toEqual([c.body.confrontation]);
    // the same confrontation again is the same answer, not another step
    expect((await post("save", "bakery", "/confront", { person_id: d.culprits[0], claim_key: claims[0].claim_key, finding_id: d.findings[0] })).body.confrontation).toEqual(c.body.confrontation);
    // an autosave of the scene does not lose the confrontation
    expect((await put("save", "bakery", { scene: "confrontation" })).body.confrontations.length).toBe(1);
    // a connection removed from the board leaves the draft
    await request(app).delete(`/api/cases/${cases.bakery}/board/connections/${d.connections[0]}`).set(auth("save"));
    expect((await get("save", "bakery")).body.connection_ids).toEqual(d.connections.slice(1));
    const p = await progressOf("save", "bakery");
    expect([p.status === "submitted", p.points_remaining]).toEqual([false, 100]);
  });

  it("refuses to submit with nobody accused or one finding", T, async () => {
    await addUser("few");
    const d = await perfectDraft("few", "hall");
    await put("few", "hall", { accused_ids: [] });
    expect(code(await submit("few", "hall"))).toBe("NO_ONE_ACCUSED");
    await put("few", "hall", { accused_ids: d.culprits, finding_ids: [d.findings[0]] });
    expect(code(await submit("few", "hall"))).toBe("FINDINGS_COUNT");
  });
});

describe.concurrent("another player's records and hidden ones", () => {
  it("cannot be used, and look exactly like records that do not exist", T, async () => {
    await addUser("a"); await addUser("b");
    const a = await perfectDraft("a", "hall");
    await request(app).post(`/api/cases/${cases.hall}/open`).set(auth("b"));
    const no = "999999999999";
    const same = async (body: (v: string) => object, value: string, c: string) => {
      const [x, y] = [await put("b", "hall", body(value)), await put("b", "hall", body(no))];
      expect([x.status, code(x)]).toEqual([404, c]);
      expect(x.body).toEqual(y.body);
    };
    await same((v) => ({ finding_ids: [v] }), a.findings[0], "FINDING_NOT_FOUND");
    await same((v) => ({ event_ids: [v] }), a.events[0], "EVENT_NOT_FOUND");
    await same((v) => ({ connection_ids: [v] }), a.connections[0], "CONNECTION_NOT_FOUND");
    const press = await personsOf("press");
    await same((v) => ({ accused_ids: [v] }), String(press[1].person_id), "PERSON_NOT_FOUND");
    const victim = a.persons.find((p) => p.person_role === "victim")!;
    await same((v) => ({ accused_ids: [v] }), String(victim.person_id), "PERSON_NOT_FOUND");
    const hidden = a.persons.find((p) => p.is_hidden_initially);
    if (hidden) await same((v) => ({ accused_ids: [v] }), String(hidden.person_id), "PERSON_NOT_FOUND");
    // a refused save changes nothing, and b sees nothing of a
    expect((await get("b", "hall")).body).toMatchObject({ accused_ids: [], finding_ids: [], event_ids: [] });
    await put("b", "hall", { accused_ids: [a.innocent[0]] });
    expect(code(await post("b", "hall", "/confront", { person_id: a.innocent[0], claim_key: (await get("b", "hall", "/stage")).body.claims[a.innocent[0]][0].claim_key, finding_id: a.findings[0] }))).toBe("FINDING_NOT_FOUND");
    expect(code(await post("b", "hall", "/confront", { person_id: a.culprits[0], claim_key: "alibi", finding_id: a.findings[0] }))).toBe("NOT_ACCUSED");
    const stage = JSON.stringify((await get("b", "hall", "/stage")).body);
    for (const e of ["My account 1", "Because of the evidence."]) expect(stage).not.toContain(e);
  });
});

describe.concurrent("the solution stays closed until the submit", () => {
  it("no answer before it says who, what or whether; the ending's lines have no voice", T, async () => {
    await addUser("peek"); await addUser("peek2");
    const d = await perfectDraft("peek", "bakery");
    const e = await perfectDraft("peek2", "bakery");
    await put("peek2", "bakery", { accused_ids: [e.innocent[0]] });
    expect(code(await get("peek", "bakery", "/result"))).toBe("CONCLUSION_NOT_SUBMITTED");
    const talk = async (who: string, person: string, findings: string[]) => {
      const claim = (await get(who, "bakery", "/stage")).body.claims[person]?.[0]?.claim_key;
      const all = [];
      for (const f of findings.slice(0, 3)) all.push((await post(who, "bakery", "/confront", { person_id: person, claim_key: claim, finding_id: f })).body);
      return all;
    };
    const guilty = await talk("peek", d.culprits[0], d.findings), innocent = await talk("peek2", e.innocent[0], e.findings);
    const feelings = (x: any[]) => x.map((r) => [Object.keys(r).sort(), Object.keys(r.confrontation).sort(), r.confrontation.emotion]);
    expect(feelings(guilty)).toEqual(feelings(innocent));                  // the guilty and the innocent look the same
    const stages = [(await get("peek", "bakery", "/stage")).body, (await get("peek2", "bakery", "/stage")).body];
    const text = JSON.stringify([guilty, innocent, stages, (await get("peek", "bakery")).body]);
    const facts = await prisma.character_knowledge.findMany({ where: { persons: { case_id: cases.bakery } } });
    for (const secret of [d.sol.solution_narrative.slice(0, 40), ...facts.map((f) => f.fact_text), ...d.sol.solution_timeline.map((t) => t.title)]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/"(culprit\w*|importance|critical|red_herring|verdict|outcome|score\w*|is_truthful|clue_id|weights?|narrative|confession\w*)"/i);

    // the voice of the end is refused exactly like a line that does not exist
    const nothing = await post("peek", "bakery", "/voice", { line_id: "nothing:1" });
    expect(nothing.status).toBe(404);
    for (const l of ["truth:1", "outcome:1", "score:1", `culprit:${d.culprits[0]}`, `confession:${d.culprits[0]}:1`, `innocent:${d.innocent[0]}`, `accuse:${d.innocent[0]}`, `true_event:${d.sol.solution_timeline[0].sol_event_id}`]) {
      const v = await post("peek", "bakery", "/voice", { line_id: l });
      expect([v.status, v.body], l).toEqual([404, nothing.body]);
    }
    // a line of the stage is allowed: it gets as far as the voice service, which has no key here
    const heard = await Promise.all(stages[0].lines.map((l: any) => post("peek", "bakery", "/voice", { line_id: l.line_id })));
    expect([...new Set(heard.map(code))]).toEqual(["AI_NOT_CONFIGURED"]);
    await submit("peek", "bakery");
    expect(code(await post("peek", "bakery", "/voice", { line_id: "truth:1" }))).toBe("AI_NOT_CONFIGURED");
    expect((await post("peek2", "bakery", "/voice", { line_id: "truth:1" })).status).toBe(404);   // the other player has not submitted
  });
});

describe.concurrent("the submit happens once", () => {
  it("six at the same moment: one scores, all get the same result", T, async () => {
    await addUser("race");
    await perfectDraft("race", "hall");
    const all = await Promise.all(Array.from({ length: 6 }, () => submit("race", "hall")));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
    for (const r of all) expect(r.body).toEqual(all[0].body);
    const p = await progressOf("race", "hall");
    expect(await prisma.final_conclusions.count({ where: { progress_id: p.progress_id } })).toBe(1);
  });

  it("saves racing with a submit never change what was sealed", T, async () => {
    await addUser("race2");
    const d = await perfectDraft("race2", "hall");
    const [s, ...saves] = await Promise.all([submit("race2", "hall"), ...Array.from({ length: 4 }, () => put("race2", "hall", { accused_ids: [d.innocent[0]] }))]);
    for (const x of saves) expect([200, 409]).toContain(x.status);
    // the draft moved while the case was being read: refused, so nothing half-read is sealed
    if (s.status !== 201) expect(code(s)).toBe("DRAFT_CHANGED");
    const end = s.status === 201 ? s : await submit("race2", "hall");
    const people = await prisma.conclusion_people.findMany({ where: { final_conclusions: { progress_id: (await progressOf("race2", "hall")).progress_id } } });
    expect(people.map((p) => String(p.person_id)).sort()).toEqual([...end.body.accused.correct, ...end.body.accused.innocent].map((p: any) => p.person_id).sort());
  });

  it("the connection drops after sending: asking again gives the saved result", T, async () => {
    await addUser("drop");
    await perfectDraft("drop", "press");
    const server = app.listen(0);
    try {
      await new Promise<void>((done) => {
        const body = JSON.stringify({ confirm: true });
        const r = http.request({ port: (server.address() as AddressInfo).port, path: url("press", "/submit"), method: "POST", headers: { ...auth("drop"), "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } });
        r.on("error", () => done());
        r.end(body, () => setTimeout(() => { r.destroy(); done(); }, 60));   // sent, and gone before any answer
      });
      const again = await submit("drop", "press");
      expect([200, 201]).toContain(again.status);
      expect((await get("drop", "press", "/result")).body).toEqual(again.body);
      expect((await submit("drop", "press")).body).toEqual(again.body);
    } finally { await new Promise((ok) => server.close(ok)); }
  });
});

it("nothing of any other case in the database changed", T, async () => {
  expect(await digestOfOthers()).toBe(others);
});
