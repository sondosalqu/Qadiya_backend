import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { publishFixtures, purgeTestCases } from "./fixtures.js";
import { signToken } from "../../src/utils/jwt.js";
import { visiblePersons, type PlayerScope } from "../../src/services/player-access.service.js";

/* The case file a player reads, and what stays hidden (Part B) until an unlock rule fires
   for THIS player. Builds its own cases on the Neon test branch and deletes them at the end.

   Every hidden item carries the marker HID-<run> in its text, so a test can search the whole
   JSON of a response for it: nothing hidden may appear anywhere, in any field. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const HID = `HID-${RUN}`;                 // in every hidden text
const SECRET = `SECRET-${RUN}`;           // in fields a player never gets (AI prompt, speaking style)
const T = { timeout: 90_000 };

type Ids = Record<string, bigint>;
const x: Ids = {};      // case X (published)
const y: Ids = {};      // case Y (published, another case)
const z: Ids = {};      // case Z (a draft)
const users: Ids = {};
const tok: Record<string, string> = {};

const need = (o: Ids, k: string) => {
  const v = o[k];
  if (typeof v !== "bigint") throw new Error(`fixture ${k} was not created`);   // never an undefined filter
  return v;
};
const get = (who: string, path: string) => {
  const r = request(app).get(`/api/cases/${path}`);
  return who ? r.set({ Authorization: `Bearer ${tok[who]}` }) : r;
};
const allOf = async (who: string, caseId: bigint) => {
  const paths = ["file", "people", "statements", "social"];
  const people = await get(who, `${caseId}/people`);
  const profiles = await Promise.all(
    (people.body.people ?? []).map((p: any) => get(who, `${caseId}/people/${p.person_id}`)),
  );
  const rest = await Promise.all(paths.map((p) => get(who, `${caseId}/${p}`)));
  for (const r of [people, ...profiles, ...rest]) expect(r.status).toBe(200);
  return JSON.stringify([...rest.map((r) => r.body), ...profiles.map((r) => r.body)]);
};
// the JSON fields that may hold the id of each fixture (ids of different tables can be the same number)
const FIELDS: Record<string, string[]> = {
  ph: ["person_id", "other_person_id", "victim_person_id"], pc: ["person_id", "other_person_id", "victim_person_id"],
  s2: ["statement_id"], s3: ["statement_id"], post2: ["post_id"], post3: ["post_id"], r2: ["report_id"],
  c2: ["connection_id"], c3: ["connection_id"], eh: ["related_evidence_id"],
};
const expectNoId = (all: string, k: string) => {
  for (const f of FIELDS[k]) expect(all, `${k} as ${f}`).not.toContain(`"${f}":"${need(x, k)}"`);
};
const fire = async (who: string, rule: string) => {
  const progress = await prisma.case_progress.findUniqueOrThrow({
    where: { case_id_user_id: { case_id: need(x, "case"), user_id: need(users, who) } }, select: { progress_id: true },
  });
  await prisma.progress_unlocks.create({ data: { progress_id: progress.progress_id, rule_id: need(x, rule) } });
};

async function makeCase(o: Ids, number: string) {
  o.case = (await prisma.cases.create({
    data: { case_number: number, title: `Case ${number}`, case_type: "murder", created_by: need(users, "admin"),
            summary_text: "Summary", initial_brief: "Brief", publish_status: "draft" },   // published once filled (v4.9)
    select: { case_id: true },
  })).case_id;
  o.clue = (await prisma.clues.create({ data: { case_id: o.case, code: "CL-01", title: "A clue" }, select: { clue_id: true } })).clue_id;
}

const person = async (o: Ids, key: string, name: string, hidden: boolean, order: number) => {
  o[key] = (await prisma.persons.create({
    data: { case_id: need(o, "case"), full_name: name, person_role: "suspect", is_hidden_initially: hidden, display_order: order,
            personality_prompt: `${SECRET} prompt`, speaking_style: `${SECRET} style`, code: `P-0${order}` },
    select: { person_id: true },
  })).person_id;
};

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["a", "investigator"], ["b", "investigator"], ["c", "investigator"]] as const) {
    const name = `cf_${RUN.toLowerCase()}_${k}`;
    users[k] = (await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id;
    tok[k] = signToken({ sub: String(users[k]), role });
  }

  await makeCase(x, `TEST-CF-${RUN}`);
  await makeCase(y, `TEST-CF2-${RUN}`);
  await makeCase(z, `TEST-CF3-${RUN}`);   // stays a draft
  const c = need(x, "case");

  await person(x, "p1", "Visible One", false, 1);
  await person(x, "p2", "Visible Two", false, 2);
  await person(x, "ph", `Hidden Person ${HID}`, true, 3);          // revealed by rule r_ph
  await person(x, "pc", `Confronted Person ${HID}`, true, 4);      // trigger of a confront rule, never revealed

  const conn = async (k: string, a: string, b: string, hidden: boolean, label: string) => {
    x[k] = (await prisma.person_connections.create({
      data: { case_id: c, person_a_id: need(x, a), person_b_id: need(x, b), relation_label: label, is_hidden_initially: hidden },
      select: { connection_id: true },
    })).connection_id;
  };
  await conn("c1", "p1", "p2", false, "neighbours");
  await conn("c2", "p1", "ph", false, `knows ${HID}`);   // visible connection, hidden person
  await conn("c3", "p1", "p2", true, `secret ${HID}`);   // hidden connection, visible people

  const st = async (k: string, p: string, hidden: boolean, text: string) => {
    x[k] = (await prisma.statements.create({
      data: { case_id: c, person_id: need(x, p), statement_type: "suspect_initial", statement_text: text, is_hidden_initially: hidden },
      select: { statement_id: true },
    })).statement_id;
  };
  await st("s1", "p1", false, "I was at home");
  await st("s2", "p1", true, `I lied ${HID}`);
  await st("s3", "ph", false, `statement of a hidden person ${HID}`);

  const post = async (k: string, p: string, hidden: boolean, caption: string, tags: string[]) => {
    x[k] = (await prisma.social_posts.create({
      data: { case_id: c, person_id: need(x, p), caption, is_hidden_initially: hidden, image_url: hidden ? `/media/${RUN.toLowerCase()}-hidden.jpg` : null },
      select: { post_id: true },
    })).post_id;
    for (const t of tags) await prisma.social_post_tags.create({ data: { post_id: x[k], person_id: need(x, t) } });
  };
  await post("post1", "p1", false, "At the party", ["p2", "ph"]);
  await post("post2", "p2", true, `hidden post ${HID}`, []);
  await post("post3", "ph", false, `post of a hidden person ${HID}`, []);

  x.r1 = (await prisma.police_reports.create({ data: { case_id: c, report_type: "initial", title: "Report one", content: "Visible report" }, select: { report_id: true } })).report_id;
  x.r2 = (await prisma.police_reports.create({ data: { case_id: c, report_type: "lab", title: `Lab ${HID}`, content: `hidden report ${HID}`, is_hidden_initially: true }, select: { report_id: true } })).report_id;

  x.ev = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", title: "Knife", code: "E-01" }, select: { evidence_id: true } })).evidence_id;
  x.eh = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", title: `Glove ${HID}`, code: "E-02", is_hidden_initially: true }, select: { evidence_id: true } })).evidence_id;
  x.o1 = (await prisma.police_observations.create({ data: { case_id: c, description: "Near the door", related_evidence_id: x.eh }, select: { observation_id: true } })).observation_id;
  x.o2 = (await prisma.police_observations.create({ data: { case_id: c, description: "On the table", related_evidence_id: x.ev }, select: { observation_id: true } })).observation_id;

  const rule = async (k: string, target: Record<string, bigint>, confront?: string) => {
    x[k] = (await prisma.unlock_rules.create({
      data: { case_id: c, trigger_type: confront ? "confront" : "clue_found", trigger_clue_id: need(x, "clue"),
              trigger_person_id: confront ? need(x, confront) : null, ...target },
      select: { rule_id: true },
    })).rule_id;
  };
  await rule("r_ph", { unlock_person_id: need(x, "ph") });
  await rule("r_s2", { unlock_statement_id: need(x, "s2") });
  await rule("r_post2", { unlock_post_id: need(x, "post2") });
  await rule("r_c3", { unlock_connection_id: need(x, "c3") });
  await rule("r_r2", { unlock_report_id: need(x, "r2") }, "pc");      // confront pc → reveals the report, NOT pc

  y.p = (await prisma.persons.create({ data: { case_id: need(y, "case"), full_name: "Other case person", person_role: "witness" }, select: { person_id: true } })).person_id;
  y.rule = (await prisma.unlock_rules.create({
    data: { case_id: need(y, "case"), trigger_type: "clue_found", trigger_clue_id: need(y, "clue"), unlock_person_id: y.p },
    select: { rule_id: true },
  })).rule_id;

  // the victim is the hidden person (the API names it only to who revealed it)
  await prisma.cases.update({ where: { case_id: c }, data: { victim_person_id: need(x, "ph") } });
  await publishFixtures(c, need(y, "case"));   // filled as drafts, then published (v4.9)

  // a and b open case X (c never does)
  for (const who of ["a", "b"]) expect((await request(app).post(`/api/cases/${c}/open`).set({ Authorization: `Bearer ${tok[who]}` })).status).toBe(200);
}, 180_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [`TEST-CF-${RUN}`, `TEST-CF2-${RUN}`, `TEST-CF3-${RUN}`] });
  await prisma.users.deleteMany({ where: { username: { startsWith: `cf_${RUN.toLowerCase()}_` } } });
}, 60_000);

describe("access", () => {
  it("401 without a token", T, async () => {
    expect((await get("", `${need(x, "case")}/file`)).status).toBe(401);
  });

  it("403 for a player who did not open the case", T, async () => {
    for (const p of ["file", "people", "statements", "social", `people/${need(x, "p1")}`]) {
      const r = await get("c", `${need(x, "case")}/${p}`);
      expect(r.status, p).toBe(403);
      expect(r.body.code ?? r.body.error?.code ?? JSON.stringify(r.body)).toContain("CASE_NOT_STARTED");
    }
  });

  it("404 for a draft case, a missing case, and a hidden person; 422 for a bad id", T, async () => {
    expect((await get("a", `${need(z, "case")}/file`)).status).toBe(404);   // a draft (a published case never goes back)

    expect((await get("a", `999999999999/file`)).status).toBe(404);
    expect((await get("a", `${need(x, "case")}/people/${need(x, "ph")}`)).status).toBe(404);
    expect((await get("a", `${need(x, "case")}/people/${need(y, "p")}`)).status).toBe(404);   // a person of another case
    expect((await get("a", `abc/file`)).status).toBe(422);   // the project answers validation errors with 422
  });
});

describe("before any unlock", () => {
  it("nothing of Part B, and no secret field, appears anywhere in any response", T, async () => {
    const all = await allOf("a", need(x, "case"));
    expect(all).not.toContain(HID);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("personality_prompt");
    expect(all).not.toContain("speaking_style");
    expect(all).not.toContain(`${RUN.toLowerCase()}-hidden.jpg`);
    for (const k of Object.keys(FIELDS)) expectNoId(all, k);
  });

  it("a post keeps only the tags of visible people; an observation names only a visible exhibit", T, async () => {
    const posts = (await get("a", `${need(x, "case")}/social`)).body.posts;
    expect(posts.map((p: any) => p.post_id)).toEqual([String(need(x, "post1"))]);
    expect(posts[0].tagged.map((t: any) => t.person_id)).toEqual([String(need(x, "p2"))]);

    const file = (await get("a", `${need(x, "case")}/file`)).body;
    const obs = new Map(file.observations.map((o: any) => [o.observation_id, o.related_evidence_id]));
    expect(obs.get(String(need(x, "o1")))).toBeNull();
    expect(obs.get(String(need(x, "o2")))).toBe(String(need(x, "ev")));
    expect(file.reports.map((r: any) => r.report_id)).toEqual([String(need(x, "r1"))]);
  });

  it("a profile shows only visible connections whose two people are visible", T, async () => {
    const p1 = (await get("a", `${need(x, "case")}/people/${need(x, "p1")}`)).body.person;
    expect(p1.connections.map((c: any) => c.connection_id)).toEqual([String(need(x, "c1"))]);
    expect(p1.statements.map((s: any) => s.statement_id)).toEqual([String(need(x, "s1"))]);
  });
});

describe("unlocks", () => {
  it("confronting a hidden person reveals the rule's target, never that person (the wrong relation)", T, async () => {
    await fire("a", "r_r2");
    const file = (await get("a", `${need(x, "case")}/file`)).body;
    expect(file.reports.map((r: any) => r.report_id)).toContain(String(need(x, "r2")));
    const people = (await get("a", `${need(x, "case")}/people`)).body.people.map((p: any) => p.person_id);
    expect(people).not.toContain(String(need(x, "pc")));
    expect((await get("a", `${need(x, "case")}/people/${need(x, "pc")}`)).status).toBe(404);
  });

  it("revealed items appear for that player, with what depended on them", T, async () => {
    for (const r of ["r_ph", "r_s2", "r_post2", "r_c3"]) await fire("a", r);
    const c = need(x, "case");

    const people = (await get("a", `${c}/people`)).body.people.map((p: any) => p.person_id);
    expect(people).toContain(String(need(x, "ph")));
    expect((await get("a", `${c}/people/${need(x, "ph")}`)).status).toBe(200);

    const st = (await get("a", `${c}/statements`)).body.statements.map((s: any) => s.statement_id);
    expect(st).toEqual(expect.arrayContaining([String(need(x, "s2")), String(need(x, "s3"))]));   // s3: its author is now visible

    const posts = (await get("a", `${c}/social`)).body.posts;
    expect(posts.map((p: any) => p.post_id)).toEqual(expect.arrayContaining([String(need(x, "post2")), String(need(x, "post3"))]));
    expect(posts.find((p: any) => p.post_id === String(need(x, "post1"))).tagged.map((t: any) => t.person_id))
      .toEqual(expect.arrayContaining([String(need(x, "ph"))]));

    const p1 = (await get("a", `${c}/people/${need(x, "p1")}`)).body.person;
    expect(p1.connections.map((k: any) => k.connection_id).sort())
      .toEqual([need(x, "c1"), need(x, "c2"), need(x, "c3")].map(String).sort());

    // still never the secret fields, and never the confronted person
    const all = await allOf("a", c);
    expect(all).not.toContain(SECRET);
    expectNoId(all, "pc");
  });

  it("another player who opened the same case still sees none of it", T, async () => {
    const all = await allOf("b", need(x, "case"));
    expect(all).not.toContain(HID);
    for (const k of Object.keys(FIELDS)) expectNoId(all, k);
  });

  it("the victim is named only when the victim is visible", T, async () => {
    expect((await get("a", `${need(x, "case")}/file`)).body.case.victim_person_id).toBe(String(need(x, "ph")));
    expect((await get("b", `${need(x, "case")}/file`)).body.case.victim_person_id).toBeNull();
  });
});

describe("rules belong to their case (the database refuses the rest)", () => {
  it("a rule of case Y cannot target an item of case X", T, async () => {
    // on a draft (a published case refuses any new rule anyway): the cross-case check itself
    await expect(prisma.unlock_rules.create({
      data: { case_id: need(z, "case"), trigger_type: "clue_found", trigger_clue_id: need(z, "clue"), unlock_statement_id: need(x, "s2") },
    })).rejects.toThrow(/belongs to case/);
  });

  it("a player's progress in case X cannot hold an unlock of a rule of case Y", T, async () => {
    const progress = await prisma.case_progress.findUniqueOrThrow({
      where: { case_id_user_id: { case_id: need(x, "case"), user_id: need(users, "b") } }, select: { progress_id: true },
    });
    await expect(prisma.progress_unlocks.create({ data: { progress_id: progress.progress_id, rule_id: need(y, "rule") } })).rejects.toThrow();
  });

  it("a visibility filter refuses a missing id instead of dropping the filter", () => {
    expect(() => visiblePersons({ userId: 1n, caseId: 1n, progressId: undefined } as unknown as PlayerScope)).toThrow(/progressId/);
    expect(() => visiblePersons({ userId: 1n, caseId: undefined, progressId: 1n } as unknown as PlayerScope)).toThrow(/caseId/);
  });
});
