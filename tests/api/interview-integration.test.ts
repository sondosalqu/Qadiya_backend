import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";

/* Mayar's interviews (ask / confront / voice) merged with our steps: Draft Only, Game Rules, the
   points ledger, Step 3.8 notifications, Character Knowledge, signed file links.
   Gemini is a mock: no request leaves the machine, and the test sees exactly what would be sent.
   A published TEST-IV-… case on the Neon test branch, two players, removed at the end. */

const ai = vi.hoisted(() => ({
  generateJson: vi.fn(),
  generateSpeech: vi.fn(),
}));
vi.mock("../../src/services/gemini.service.js", () => ({
  geminiEnabled: () => true,
  generateJson: ai.generateJson,
  generateSpeech: ai.generateSpeech,
}));

const { createApp } = await import("../../src/app.js");
const { prisma } = await import("../../src/lib/prisma.js");
const { signToken } = await import("../../src/utils/jwt.js");
const { env } = await import("../../src/config/env.js");
const { HttpError } = await import("../../src/utils/HttpError.js");
const { createFinding } = await import("../../src/services/finding.service.js");
const { publishFixtures, purgeTestCases } = await import("./fixtures.js");

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = `TEST-IV-case-${RUN}`;
const T = { timeout: 90_000 };
const ids: Record<string, bigint> = {};
const tok: Record<string, string> = {};
const need = (k: string) => { const v = ids[k]; if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`); return v; };
const auth = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const base = (person: string) => `/api/cases/${need("case")}/interviews/${need(person)}`;
const SECRET = `NEVER-${RUN}`;
const HIDDEN_TEXT = `HIDDEN-STATEMENT-${RUN}`;

const reply = (text = "I was at home.") => ({ reply: text, mood: "nervous", used_fact_ids: [] });
const points = async (who: string) =>
  (await prisma.case_progress.findUniqueOrThrow({ where: { progress_id: need(`prog_${who}`) }, select: { points_remaining: true } })).points_remaining;
const spends = (who: string) => prisma.progress_activity.count({ where: { progress_id: need(`prog_${who}`), points_delta: { lt: 0 } } });
const unlocked = async (who: string) =>
  (await prisma.progress_unlocks.findMany({ where: { progress_id: need(`prog_${who}`) }, select: { rule_id: true } })).map((r) => r.rule_id);
const sentToAi = () => JSON.stringify(ai.generateJson.mock.calls);

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"]] as const) {
    const name = `iv_${RUN.toLowerCase()}_${k}`;
    ids[`u_${k}`] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[`u_${k}`]), role });
  }
  ids.case = (await prisma.cases.create({
    data: { case_number: NUM, title: "Interviews", case_type: "theft", created_by: need("u_admin"),
            initial_points: 100, cost_start_interview: 5, cost_confront: 2 },
    select: { case_id: true },
  })).case_id;
  const c = need("case");
  const person = async (k: string, data: object) => {
    ids[k] = (await prisma.persons.create({ data: { case_id: c, person_role: "suspect", ...data } as never, select: { person_id: true } })).person_id;
  };
  await person("s", { full_name: "Omar Khatib", photo_url: "/media/iv-omar.jpg", personality_prompt: "Calm", speaking_style: "Short" });
  await person("w", { full_name: "Lina Saleem", person_role: "witness" });
  await person("v", { full_name: "Rami Haddad", person_role: "victim", is_interrogable: false });
  await person("h", { full_name: "Hidden Hani", is_hidden_initially: true });
  ids.st_h = (await prisma.statements.create({
    data: { case_id: c, person_id: need("h"), statement_type: "witness", statement_text: HIDDEN_TEXT, is_hidden_initially: true }, select: { statement_id: true },
  })).statement_id;
  const evidence = async (k: string, code: string, title: string) => {
    ids[k] = (await prisma.evidence_items.create({
      data: { case_id: c, code, title, origin_type: "police", media_type: "image", is_hidden_initially: true }, select: { evidence_id: true },
    })).evidence_id;
  };
  await evidence("e_glove", "E-01", "Bloody glove");
  await evidence("e_ticket", "E-02", "Parking ticket");
  await evidence("e_phone", "E-03", "Burner phone");
  for (const k of ["k1", "k2"])
    ids[k] = (await prisma.clues.create({ data: { case_id: c, code: `CL-${k.toUpperCase()}`, title: `Clue ${k}` }, select: { clue_id: true } })).clue_id;

  const fact = async (k: string, data: object) => {
    ids[k] = (await prisma.character_knowledge.create({ data: { person_id: need("s"), ...data } as never, select: { knowledge_id: true } })).knowledge_id;
  };
  await fact("f_free", { fact_text: "I was at the bar until ten", disclosure: "free", is_truthful: true });
  await fact("f_conf", { fact_text: "I hid the knife in the car", disclosure: "on_confront", is_truthful: true, reveal_clue_id: need("k1") });
  await fact("f_lie", { fact_text: "I never touched any knife", disclosure: "on_confront", is_truthful: false, reveal_clue_id: need("k1") });
  await fact("f_never", { fact_text: `${SECRET} I owed him money`, disclosure: "never", is_truthful: true });

  const rule = async (k: string, data: object) => {
    ids[k] = (await prisma.unlock_rules.create({ data: { case_id: c, ...data } as never, select: { rule_id: true } })).rule_id;
  };
  // a finding with k1: one item becomes visible, one stays hidden (its author is hidden)
  await rule("r_glove", { trigger_type: "clue_found", trigger_clue_id: need("k1"), unlock_evidence_id: need("e_glove"), notify_message: "ADMIN-GLOVE" });
  await rule("r_hidden", { trigger_type: "clue_found", trigger_clue_id: need("k1"), unlock_statement_id: need("st_h"), notify_message: `ADMIN-SECRET-${RUN}` });
  // confronting Omar with k1: the same two kinds
  await rule("r_c_ticket", { trigger_type: "confront", trigger_clue_id: need("k1"), trigger_person_id: need("s"), unlock_evidence_id: need("e_ticket"), notify_message: "ADMIN-TICKET" });
  await rule("r_c_hidden", { trigger_type: "confront", trigger_clue_id: need("k1"), trigger_person_id: need("s"), unlock_statement_id: need("st_h"), notify_message: `ADMIN-CONFRONT-SECRET-${RUN}` });
  // confronting Omar with k2 (used when Gemini fails)
  await rule("r_c_phone", { trigger_type: "confront", trigger_clue_id: need("k2"), trigger_person_id: need("s"), unlock_evidence_id: need("e_phone"), notify_message: "ADMIN-PHONE" });

  await publishFixtures(c);
  for (const who of ["a", "b"]) {
    expect((await request(app).post(`/api/cases/${c}/open`).set(auth(who))).status).toBe(200);
    ids[`prog_${who}`] = (await prisma.case_progress.findFirstOrThrow({ where: { case_id: c, user_id: need(`u_${who}`) }, select: { progress_id: true } })).progress_id;
  }
  const find = async (who: string, k: string, clue: string) => {
    ids[k] = (await createFinding({ progressId: need(`prog_${who}`), caseId: c, title: `${who} ${clue}`, description: null,
      mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual", clueId: need(clue) })).evidenceId;
  };
  await find("b", "find_b_k1", "k1");
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [NUM] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `iv_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("a finding that fires unlock rules (Mayar's finding.service + Step 3.8)", () => {
  it("the response names only what the player can see now; the hidden statement says nothing, here and in /notifications", T, async () => {
    const r = await createFinding({ progressId: need("prog_a"), caseId: need("case"), title: "Knife mark", description: null,
      mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual", clueId: need("k1") });
    ids.find_a_k1 = r.evidenceId;
    expect(r.notifications).toEqual(["ADMIN-GLOVE"]);
    expect(await unlocked("a")).toEqual(expect.arrayContaining([need("r_glove"), need("r_hidden")]));   // both written

    const n = await request(app).get(`/api/cases/${need("case")}/notifications`).set(auth("a"));
    expect(n.status).toBe(200);
    expect(n.body.notifications.map((x: any) => x.id)).toEqual([`evidence:${need("e_glove")}`]);
    expect(JSON.stringify(n.body)).not.toContain(`ADMIN-SECRET-${RUN}`);
  });
});

describe("who can be interviewed", () => {
  it("the list has only visible people who can be interviewed; hidden 404, the victim 409, not started 409", T, async () => {
    const list = await request(app).get(`/api/cases/${need("case")}/interviews`).set(auth("a"));
    expect(list.status).toBe(200);
    expect(list.body.people.map((p: any) => p.full_name).sort()).toEqual(["Lina Saleem", "Omar Khatib"]);
    expect(list.body).toMatchObject({ cost_start_interview: 5, cost_confront: 2 });
    expect((await request(app).get(base("h")).set(auth("a"))).status).toBe(404);
    expect((await request(app).post(`${base("h")}/start`).set(auth("a"))).status).toBe(404);
    const victim = await request(app).post(`${base("v")}/start`).set(auth("a"));
    expect(victim.status).toBe(409);
    expect(victim.body.error.code).toBe("NOT_INTERROGABLE");
    const early = await request(app).post(`${base("s")}/messages`).set(auth("a")).send({ text: "Hello?" });
    expect(early.status).toBe(409);
    expect(ai.generateJson).not.toHaveBeenCalled();
  });

  it("a photo of the case media step comes as a full link (the Case File's fileUrl, signed when signing is on)", T, async () => {
    const r = await request(app).get(base("s")).set(auth("a"));
    expect(r.status).toBe(200);
    expect(r.body.person.photo_url.startsWith(`${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/media/iv-omar.jpg`)).toBe(true);
    expect(r.body.person).not.toHaveProperty("personality_prompt");
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });
});

describe("points (the ledger)", () => {
  it("opening the room takes no points, however often; it is not an interview and not paid yet", T, async () => {
    const before = await points("a");
    const first = await request(app).post(`${base("s")}/start`).set(auth("a"));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ already_started: false, points_remaining: before });
    const again = await request(app).post(`${base("s")}/start`).set(auth("a"));
    expect(again.body).toMatchObject({ already_started: true, points_remaining: before });
    expect(await points("a")).toBe(before);
    expect((await request(app).get(base("s")).set(auth("a"))).body).toMatchObject({ started: true, paid: false });
  });

  it("the AI fails on the first question: nothing is charged or saved; the same when the points do not reach", T, async () => {
    const before = await points("a");
    ai.generateJson.mockRejectedValueOnce(new HttpError(503, "The AI service is not available", "AI_UNAVAILABLE"));
    const down = await request(app).post(`${base("s")}/messages`).set(auth("a")).send({ text: "Where were you?" });
    expect(down.status).toBe(503);
    expect(await points("a")).toBe(before);
    expect(await spends("a")).toBe(0);
    expect(await prisma.interview_messages.count({ where: { interview_sessions: { progress_id: need("prog_a") } } })).toBe(0);

    await prisma.case_progress.update({ where: { progress_id: need("prog_a") }, data: { points_remaining: 4 } });
    try {
      ai.generateJson.mockClear();
      const poor = await request(app).post(`${base("s")}/messages`).set(auth("a")).send({ text: "Where were you?" });
      expect([poor.status, poor.body.error.code]).toEqual([402, "NOT_ENOUGH_POINTS"]);
      expect((await request(app).post(`${base("w")}/start`).set(auth("a"))).status).toBe(402);    // no room for who cannot pay its first answer
      expect(ai.generateJson).not.toHaveBeenCalled();
    } finally {
      await prisma.case_progress.update({ where: { progress_id: need("prog_a") }, data: { points_remaining: before } });
    }
  });
});

describe("asking (Gemini mocked)", () => {
  it("the prompt never holds a 'never' fact, an on_confront fact before it is revealed, or a hidden statement; the answer is saved", T, async () => {
    ai.generateJson.mockClear();
    ai.generateJson.mockResolvedValueOnce(reply("I was at the bar."));
    const before = await points("a");
    const r = await request(app).post(`${base("s")}/messages`).set(auth("a")).send({ text: "Where were you?" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ reply: "I was at the bar.", mood: "nervous", notifications: [], points_remaining: before - 5 });   // the first answer pays the interview
    expect(await points("a")).toBe(before - 5);
    const sent = sentToAi();
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain("I hid the knife");
    expect(sent).not.toContain("I never touched any knife");
    expect(sent).not.toContain(HIDDEN_TEXT);
    expect(await prisma.interview_messages.count({ where: { interview_sessions: { progress_id: need("prog_a") } } })).toBe(2);

    // the next questions are free
    ai.generateJson.mockResolvedValueOnce(reply("Until midnight."));
    const next = await request(app).post(`${base("s")}/messages`).set(auth("a")).send({ text: "Until when?" });
    expect(next.body.points_remaining).toBe(before - 5);
    expect((await request(app).get(base("s")).set(auth("a"))).body.paid).toBe(true);
  });
});

describe("confronting (Gemini mocked)", () => {
  it("a finding with the clue reveals the true fact, never the lie; costs 2 once; the response names only the visible unlock", T, async () => {
    const before = await points("a");
    ai.generateJson.mockResolvedValueOnce(reply("Fine. I hid it."));
    const r = await request(app).post(`${base("s")}/confront`).set(auth("a")).send({ finding_id: String(need("find_a_k1")), text: "Explain this." });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.revealed.map((f: any) => f.fact_text)).toEqual(["I hid the knife in the car"]);
    expect(r.body.points_remaining).toBe(before - 2);
    expect(r.body.notifications).toEqual(["ADMIN-TICKET"]);
    expect(JSON.stringify(r.body)).not.toContain(`ADMIN-CONFRONT-SECRET-${RUN}`);
    expect(await unlocked("a")).toEqual(expect.arrayContaining([need("r_c_ticket"), need("r_c_hidden")]));
    expect(await prisma.progress_revealed_facts.count({ where: { progress_id: need("prog_a"), knowledge_id: need("f_lie") } })).toBe(0);

    // the same finding again: no new charge, nothing new revealed or notified
    ai.generateJson.mockResolvedValueOnce(reply("I told you."));
    const again = await request(app).post(`${base("s")}/confront`).set(auth("a")).send({ finding_id: String(need("find_a_k1")), text: "Again." });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ revealed: [], notifications: [], points_remaining: before - 2 });
    expect(await points("a")).toBe(before - 2);
  });

  it("when Gemini fails nothing is charged, saved, revealed or unlocked", T, async () => {
    const f = await createFinding({ progressId: need("prog_a"), caseId: need("case"), title: "Phone", description: null,
      mediaType: "image", fileUrl: null, thumbnailUrl: null, createdVia: "manual", clueId: need("k2") });
    const before = { pts: await points("a"), spends: await spends("a"),
      msgs: await prisma.interview_messages.count({ where: { interview_sessions: { progress_id: need("prog_a") } } }) };
    ai.generateJson.mockRejectedValueOnce(new HttpError(502, "The AI service returned an error", "AI_ERROR"));
    const r = await request(app).post(`${base("s")}/confront`).set(auth("a")).send({ finding_id: String(f.evidenceId), text: "And this?" });
    expect(r.status).toBe(502);
    expect(await points("a")).toBe(before.pts);
    expect(await spends("a")).toBe(before.spends);
    expect(await prisma.interview_messages.count({ where: { interview_sessions: { progress_id: need("prog_a") } } })).toBe(before.msgs);
    expect(await unlocked("a")).not.toContain(need("r_c_phone"));
  });

  it("the facts revealed to A are listed for A only; B's interview starts empty", T, async () => {
    const a = await request(app).get(base("s")).set(auth("a"));
    expect(a.body.revealed.map((f: any) => f.fact_text)).toEqual(["I hid the knife in the car"]);
    expect(await request(app).post(`${base("s")}/start`).set(auth("b"))).toHaveProperty("status", 200);
    const b = await request(app).get(base("s")).set(auth("b"));
    expect(b.body).toMatchObject({ started: true, messages: [], revealed: [] });
    expect(b.body.evidence.map((e: any) => e.finding_id)).toEqual([String(need("find_b_k1"))]);   // B's own findings only
  });
});

describe("another player's things", () => {
  it("B cannot confront with A's finding, nor hear A's messages; nothing is charged", T, async () => {
    const before = await points("b");
    const r = await request(app).post(`${base("s")}/confront`).set(auth("b")).send({ finding_id: String(need("find_a_k1")), text: "Yours?" });
    expect(r.status).toBe(404);
    expect(await points("b")).toBe(before);

    const msg = await prisma.interview_messages.findFirstOrThrow({
      where: { sender_type: "person", interview_sessions: { progress_id: need("prog_a") } }, select: { message_id: true } });
    ai.generateSpeech.mockClear();
    const v = await request(app).post(`/api/interviews/messages/${msg.message_id}/voice`).set(auth("b")).send({});
    expect(v.status).toBe(404);
    expect(ai.generateSpeech).not.toHaveBeenCalled();
  });
});
