import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { createFinding } from "../../src/services/finding.service.js";

/* The player's Investigation Board, on the Neon test branch: nodes point to records the player can see,
   titles come from the records when read, no duplicates, one connection per pair, and nothing of
   another player is reachable. Builds its own cases and deletes them at the end. */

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
const base = (caseKey = "case") => `/api/cases/${need(caseKey)}/board`;
const ref = (kind: string, k: string) => ({ kind, ref_id: String(need(k)) });
const addNode = (who: string, body: object, caseKey = "case") => request(app).post(`${base(caseKey)}/nodes`).set(auth(who)).send(body);
const connect = (who: string, from: string, to: string, relation_type: string, custom_label?: string) =>
  request(app).post(`${base()}/connections`).set(auth(who)).send({ from_node_id: from, to_node_id: to, relation_type, ...(custom_label ? { custom_label } : {}) });
const board = async (who: string, caseKey = "case") => (await request(app).get(base(caseKey)).set(auth(who))).body;
const progressOf = async (who: string) => (await prisma.case_progress.findUniqueOrThrow({
  where: { case_id_user_id: { case_id: need("case"), user_id: need(who) } }, select: { progress_id: true },
})).progress_id;

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `bd_${RUN.toLowerCase()}_${k}`;
    ids[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(ids[k]), role });
  }
  for (const k of ["case", "other"])
    ids[k] = (await prisma.cases.create({
      data: { case_number: `TEST-BD-${k}-${RUN}`, title: "Board", case_type: "theft", created_by: need("admin"), publish_status: "draft" },
      select: { case_id: true },
    })).case_id;
  const c = need("case");

  const person = async (k: string, caseKey: string, name: string, hidden = false) => {
    ids[k] = (await prisma.persons.create({ data: { case_id: need(caseKey), full_name: name, person_role: "suspect", is_hidden_initially: hidden }, select: { person_id: true } })).person_id;
  };
  await person("p1", "case", "Visible Person");
  await person("p2", "case", "Second Person");
  await person("ph", "case", `Hidden Person ${HID}`, true);
  await person("pOther", "other", "Other Case Person");

  const st = async (k: string, p: string, text: string, hidden = false) => {
    ids[k] = (await prisma.statements.create({ data: { case_id: c, person_id: need(p), statement_type: "witness", statement_text: text, is_hidden_initially: hidden }, select: { statement_id: true } })).statement_id;
  };
  await st("s1", "p1", "I saw a car.");
  await st("sHidden", "p1", `Later ${HID}`, true);
  await st("sOfHidden", "ph", `Words ${HID}`);

  const ev = async (k: string, code: string, title: string, extra: object = {}) => {
    ids[k] = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", code, title, ...extra }, select: { evidence_id: true } })).evidence_id;
  };
  await ev("e1", "E-01", "Knife");
  await ev("eHidden", "E-02", `Glove ${HID}`, { is_hidden_initially: true });
  await ev("device", "E-03", "USB", { media_type: "digital" });
  ids.devClue = (await prisma.clues.create({ data: { case_id: c, code: "DEV-USB-01", title: "USB", evidence_id: need("device") }, select: { clue_id: true } })).clue_id;
  await ev("eInDevice", "E-04", `File ${HID}`, { container_clue_id: need("devClue") });

  ids.r1 = (await prisma.police_reports.create({ data: { case_id: c, report_type: "initial", title: "First patrol", content: "x", author: "Officer A" }, select: { report_id: true } })).report_id;
  ids.rHidden = (await prisma.police_reports.create({ data: { case_id: c, report_type: "lab", title: `Lab ${HID}`, content: "x", is_hidden_initially: true }, select: { report_id: true } })).report_id;
  ids.rOther = (await prisma.police_reports.create({ data: { case_id: need("other"), report_type: "initial", title: "Other", content: "x" }, select: { report_id: true } })).report_id;
  ids.o1 = (await prisma.police_observations.create({ data: { case_id: c, description: "Door open", location: "Hall" }, select: { observation_id: true } })).observation_id;
  ids.oHidden = (await prisma.police_observations.create({ data: { case_id: c, description: `Mud ${HID}`, is_hidden_initially: true }, select: { observation_id: true } })).observation_id;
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
  await purgeTestCases({ numbers: [`TEST-BD-case-${RUN}`, `TEST-BD-other-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `bd_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("access and input", () => {
  it("401 / 403 / 404 / 422 like the other player routes", T, async () => {
    expect((await request(app).get(base())).status).toBe(401);
    expect((await request(app).get(base()).set(auth("c"))).status).toBe(403);
    expect((await request(app).get(`/api/cases/999999999999/board`).set(auth("a"))).status).toBe(404);
    expect((await request(app).get(`/api/cases/abc/board`).set(auth("a"))).status).toBe(422);
  });

  it("never accepts progress_id, an unknown kind, an empty sticky note or a place off the board", T, async () => {
    for (const body of [{ ...ref("person", "p1"), progress_id: String(await progressOf("b")) }, { kind: "post", ref_id: "1" }, { kind: "note", label: "  " },
                        { kind: "note", label: "x".repeat(201) }, { ...ref("person", "p1"), x: 1e9 }, { kind: "note", label: "x", ref_id: "1" }])
      expect((await addNode("a", body)).status, JSON.stringify(body).slice(0, 60)).toBe(422);
    expect(await prisma.board_nodes.count({ where: { progress_id: await progressOf("b") } })).toBe(0);
  });
});

describe("nodes", () => {
  const node: Record<string, string> = {};

  it("puts every kind of visible record on the board; titles and subtitles come from the record", T, async () => {
    for (const [k, kind, key] of [["person", "person", "p1"], ["person2", "person", "p2"], ["evidence", "evidence", "e1"], ["finding", "evidence", "fA"],
                                  ["statement", "statement", "s1"], ["report", "report", "r1"], ["observation", "observation", "o1"], ["event", "timeline_event", "tA"]] as const) {
      const r = await addNode("a", ref(kind, key));
      expect(r.status, k).toBe(201);
      node[k] = r.body.node.node_id;
    }
    const titles = Object.fromEntries((await board("a")).nodes.map((n: any) => [n.node_id, `${n.kind}|${n.title}|${n.subtitle}`]));
    expect(titles[node.person]).toBe("person|Visible Person|suspect");
    expect(titles[node.evidence]).toBe("evidence|E-01: Knife|Police Material");
    expect(titles[node.finding]).toBe("evidence|F-001: A finding|Investigator Finding");
    expect(titles[node.statement]).toBe("statement|Statement: Visible Person|Statement (witness)");
    expect(titles[node.report]).toBe("report|First patrol|Official Report · Officer A");
    expect(titles[node.observation]).toBe("observation|Hall: Door open|Police Observation");
    expect(titles[node.event]).toBe("timeline_event|A event|Timeline Event (documented)");
  });

  it("a statement and a report with the same id number stay two different nodes", T, async () => {
    const b = (await board("a")).nodes;
    expect(b.filter((n: any) => n.kind === "statement")).toHaveLength(1);
    expect(b.filter((n: any) => n.kind === "report")).toHaveLength(1);
  });

  it("the same record or sticky text twice is one node, also for parallel clicks", T, async () => {
    const again = await addNode("a", ref("person", "p1"));
    expect(again.status).toBe(200);
    expect(again.body.node.node_id).toBe(node.person);
    const sticky = await addNode("a", { kind: "note", label: "Case Summary (Official Case File)" });
    expect(sticky.status).toBe(201);
    expect(sticky.body.node).toMatchObject({ kind: "note", ref_id: null, title: "Case Summary (Official Case File)", subtitle: "Sticky note (your own text)", thumbnail_url: null });
    node.sticky = sticky.body.node.node_id;
    expect((await addNode("a", { kind: "note", label: "Case Summary (Official Case File)" })).body.node.node_id).toBe(node.sticky);
    const parallel = await Promise.all([1, 2, 3].map(() => addNode("a", ref("statement", "s1"))));
    expect(new Set(parallel.map((r) => r.body.node.node_id))).toEqual(new Set([node.statement]));
    expect(await prisma.board_nodes.count({ where: { progress_id: await progressOf("a"), statement_id: need("s1") } })).toBe(1);
  });

  it("refuses (404) any record not visible to this player", T, async () => {
    for (const [kind, k] of [["person", "ph"], ["person", "pOther"], ["evidence", "eHidden"], ["evidence", "eInDevice"], ["evidence", "fB"],
                             ["statement", "sHidden"], ["statement", "sOfHidden"], ["report", "rHidden"], ["report", "rOther"],
                             ["observation", "oHidden"], ["timeline_event", "tB"]] as const) {
      const r = await addNode("a", ref(kind, k));
      expect(r.status, `${kind} ${k}`).toBe(404);
      expect(r.body.error?.code ?? r.body.code, `${kind} ${k}`).toBe("REF_NOT_FOUND");
    }
    expect(JSON.stringify(await board("a"))).not.toContain(HID);
  });

  it("a hidden person can be added once unlocked for this player, not for another", T, async () => {
    await prisma.progress_unlocks.create({ data: { progress_id: await progressOf("a"), rule_id: need("rule") } });
    expect((await addNode("a", ref("person", "ph"))).status).toBe(201);
    expect((await addNode("b", ref("person", "ph"))).status).toBe(404);
  });

  it("titles are read from the record each time (nothing is copied)", T, async () => {
    // a published case does not change any more (v4.9): the player's own timeline event does
    await prisma.timeline_events.update({ where: { event_id: need("tA") }, data: { title: "A event (corrected)" } });
    expect((await board("a")).nodes.find((n: any) => n.node_id === node.event).title).toBe("A event (corrected)");
    await prisma.timeline_events.update({ where: { event_id: need("tA") }, data: { title: "A event" } });
    expect((await board("a")).nodes.find((n: any) => n.node_id === node.report).title).toBe("First patrol");
  });

  it("moves a node; refuses a place off the board", T, async () => {
    const r = await request(app).patch(`${base()}/nodes/${node.person}`).set(auth("a")).send({ x: 512.5, y: -40 });
    expect(r.status).toBe(200);
    expect((await board("a")).nodes.find((n: any) => n.node_id === node.person)).toMatchObject({ x: 512.5, y: -40 });
    expect((await request(app).patch(`${base()}/nodes/${node.person}`).set(auth("a")).send({ x: 200_000, y: 0 })).status).toBe(422);
    expect((await request(app).patch(`${base()}/nodes/${node.person}`).set(auth("a")).send({ x: 1, y: 1, progress_id: "1" })).status).toBe(422);
  });

  describe("connections", () => {
    let conn: string;

    it("one connection per pair; the reverse direction replaces it; the same direction only changes the type", T, async () => {
      const r1 = await connect("a", node.person, node.evidence, "owns");
      expect(r1.status).toBe(201);
      conn = r1.body.connection.connection_id;
      const same = await connect("a", node.person, node.evidence, "found_at");
      expect(same.status).toBe(200);
      expect(same.body.connection).toMatchObject({ connection_id: conn, relation_type: "found_at" });
      const reverse = await connect("a", node.evidence, node.person, "owns");
      expect(reverse.body.connection).toMatchObject({ from_node_id: node.evidence, to_node_id: node.person, relation_type: "owns" });
      conn = reverse.body.connection.connection_id;
      const between = (await board("a")).connections.filter((c: any) =>
        [c.from_node_id, c.to_node_id].sort().join() === [node.person, node.evidence].sort().join());
      expect(between).toHaveLength(1);
    });

    it("custom needs a label; a node cannot link to itself", T, async () => {
      expect((await connect("a", node.person, node.report, "custom")).status).toBe(422);
      const c = await connect("a", node.person, node.report, "custom", "Visually Similar");
      expect(c.status).toBe(201);
      expect(c.body.connection).toMatchObject({ relation_type: "custom", custom_label: "Visually Similar" });
      expect((await connect("a", node.person, node.person, "related_to")).status).toBe(422);
      expect((await connect("a", node.person, node.report, "friends")).status).toBe(422);
    });

    it("B can neither read, move, connect nor remove A's nodes and connections", T, async () => {
      expect(await board("b")).toEqual({ nodes: [], connections: [] });
      const bNode = (await addNode("b", ref("person", "p1"))).body.node.node_id;
      for (const r of [request(app).patch(`${base()}/nodes/${node.person}`).set(auth("b")).send({ x: 0, y: 0 }),
                       request(app).delete(`${base()}/nodes/${node.person}`).set(auth("b")),
                       request(app).delete(`${base()}/connections/${conn}`).set(auth("b")),
                       connect("b", bNode, node.person, "related_to"),
                       connect("a", node.person, bNode, "related_to")])
        expect((await r).status).toBe(404);
      expect((await board("a")).nodes.find((n: any) => n.node_id === node.person)).toMatchObject({ x: 512.5 });
    });

    it("A's board is not reachable through another case's URL", T, async () => {
      expect(await board("a", "other")).toEqual({ nodes: [], connections: [] });
      expect((await request(app).patch(`${base("other")}/nodes/${node.person}`).set(auth("a")).send({ x: 0, y: 0 })).status).toBe(404);
    });

    it("removing a node removes its connections; deleting a timeline event removes its node", T, async () => {
      await connect("a", node.report, node.event, "mentions");
      expect((await request(app).delete(`${base()}/nodes/${node.report}`).set(auth("a"))).status).toBe(204);
      const after = await board("a");
      expect(after.connections.some((c: any) => c.from_node_id === node.report || c.to_node_id === node.report)).toBe(false);
      expect((await request(app).delete(`${base()}/nodes/${node.report}`).set(auth("a"))).status).toBe(404);

      expect((await request(app).delete(`/api/cases/${need("case")}/timeline/${need("tA")}`).set(auth("a"))).status).toBe(204);
      expect((await board("a")).nodes.some((n: any) => n.node_id === node.event)).toBe(false);
      expect((await request(app).delete(`${base()}/connections/${conn}`).set(auth("a"))).status).toBe(204);
      expect((await request(app).delete(`${base()}/connections/${conn}`).set(auth("a"))).status).toBe(404);
    });
  });
});
