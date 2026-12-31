import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { signToken } from "../../src/utils/jwt.js";
import { withDraftCase } from "../../src/services/draft-guard.service.js";
import { purgeTestCases } from "./fixtures.js";

/* Step 3.5 — Publish Validation through the API: GET publish-check (read only) and POST publish refuse a
   case whose Part B items, container files or critical clues the player cannot reach; the checks run in
   the publish transaction under the case lock; v4.10 refuses a publish that skipped them; nothing of it
   reaches a player. Builds TEST-PV-… drafts on the Neon test branch and removes them at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NUM = (k: string) => `TEST-PV-${k}-${RUN}`;
const T = { timeout: 120_000 };
let admin: string;
let player: string;
const users: bigint[] = [];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
type Ids = Record<string, bigint>;

/** a draft that is ready: a visible scene with a key clue (critical), a solution, a hidden report revealed by the clue */
async function readyCase(k: string): Promise<Ids> {
  const o: Ids = {};
  o.case = (await prisma.cases.create({ data: { case_number: NUM(k), title: `Publish ${k}`, case_type: "theft", created_by: users[0] }, select: { case_id: true } })).case_id;
  const c = o.case;
  o.p = (await prisma.persons.create({ data: { case_id: c, code: "P-01", full_name: "Omar Khatib", person_role: "suspect", personality_prompt: "calm" }, select: { person_id: true } })).person_id;
  o.scene = (await prisma.crime_scenes.create({ data: { case_id: c, code: "hall", title: "Hall", image_url: "/media/pv-hall.jpg" }, select: { scene_id: true } })).scene_id;
  o.key = (await prisma.clues.create({ data: { case_id: c, code: "CL-KEY", title: "Key" }, select: { clue_id: true } })).clue_id;
  o.region = (await prisma.image_regions.create({ data: { case_id: c, scene_id: o.scene, region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: o.key } , select: { region_id: true } })).region_id;
  o.report = (await prisma.police_reports.create({ data: { case_id: c, report_type: "lab", title: "Lab report", content: "x", is_hidden_initially: true }, select: { report_id: true } })).report_id;
  o.rule = (await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: o.key, unlock_report_id: o.report }, select: { rule_id: true } })).rule_id;
  await prisma.case_solutions.create({ data: { case_id: c, solution_narrative: "It was Omar." } });
  await prisma.solution_culprits.create({ data: { case_id: c, person_id: o.p } });
  await prisma.solution_timeline.create({ data: { case_id: c, seq: 1, title: "The key", match_clue_id: o.key } });
  await prisma.solution_clues.create({ data: { case_id: c, clue_id: o.key, importance: "critical" } });
  return o;
}
const check = (o: Ids, who = admin) => request(app).get(`/api/admin/cases/${o.case}/publish-check`).set(auth(who));
const publish = (o: Ids, who = admin) => request(app).post(`/api/admin/cases/${o.case}/publish`).set(auth(who));
const status = async (o: Ids) => (await prisma.cases.findUniqueOrThrow({ where: { case_id: o.case } })).publish_status;
const codesOf = (list: { code: string }[]) => list.map((p) => p.code).sort();

beforeAll(async () => {
  for (const [k, role] of [["admin", "admin"], ["player", "investigator"]] as const) {
    const name = `pv_${RUN.toLowerCase()}_${k}`;
    users.push((await prisma.users.create({
      data: { full_name: name, username: name, email: `${name}@test.local`, password_hash: "not-a-real-hash", role, email_verified_at: new Date() },
      select: { user_id: true },
    })).user_id);
    if (k === "admin") admin = signToken({ sub: String(users[0]), role }); else player = signToken({ sub: String(users[1]), role });
  }
}, 60_000);

afterAll(async () => {
  await purgeTestCases({ prefix: "TEST-PV-", suffix: `-${RUN}` });
  await prisma.users.deleteMany({ where: { user_id: { in: users } } });
}, 60_000);

describe("publish-check (read only) and publish", () => {
  it("a ready case: publish-check says ready, writes nothing, and the publish goes through", T, async () => {
    const o = await readyCase("ok");
    const before = await prisma.cases.findUniqueOrThrow({ where: { case_id: o.case } });
    const r = await check(o);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ready: true, publish_status: "draft", problems: [] });
    expect(await prisma.cases.findUniqueOrThrow({ where: { case_id: o.case } })).toEqual(before);     // nothing written
    const p = await publish(o);
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(await status(o)).toBe("published");
    const after = await check(o);                                       // still readable afterwards, for the admin
    expect(after.body).toMatchObject({ ready: true, publish_status: "published" });
  });

  it("a solution that could not score a conclusion is refused: none, no culprit, no timeline, no critical evidence", T, async () => {
    const o = await readyCase("nosol");
    const where = { case_id: o.case };
    const refused = async (code: string) => {
      expect(codesOf((await check(o)).body.problems)).toContain(code);
      const p = await publish(o);
      expect([p.status, codesOf(p.body.details).includes(code), await status(o)]).toEqual([422, true, "draft"]);
    };
    await prisma.solution_clues.updateMany({ where, data: { importance: "supporting" } });
    await refused("NO_CRITICAL_CLUE");
    await prisma.solution_timeline.deleteMany({ where });
    await refused("NO_SOLUTION_TIMELINE");
    await prisma.solution_culprits.deleteMany({ where });
    await refused("NO_CULPRIT");
    await prisma.case_solutions.delete({ where });
    await refused("NO_SOLUTION");
  });

  it("every way to be out of reach is refused by publish-check and by publish, with the same details; the case stays a draft", T, async () => {
    const o = await readyCase("bad");
    const c = o.case;
    // 1. a Part B item without any rule
    await prisma.persons.create({ data: { case_id: c, code: "P-09", full_name: "Hidden Witness", person_role: "witness", is_hidden_initially: true } });
    // 2. two hidden scenes that reveal each other
    const s1 = (await prisma.crime_scenes.create({ data: { case_id: c, code: "garage", title: "Garage", image_url: "/media/pv-g.jpg", is_hidden_initially: true }, select: { scene_id: true } })).scene_id;
    const s2 = (await prisma.crime_scenes.create({ data: { case_id: c, code: "attic", title: "Attic", image_url: "/media/pv-a.jpg", is_hidden_initially: true }, select: { scene_id: true } })).scene_id;
    const c1 = (await prisma.clues.create({ data: { case_id: c, code: "CL-G", title: "g" }, select: { clue_id: true } })).clue_id;
    const c2 = (await prisma.clues.create({ data: { case_id: c, code: "CL-A", title: "a" }, select: { clue_id: true } })).clue_id;
    await prisma.image_regions.create({ data: { case_id: c, scene_id: s1, region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: c1 } });
    await prisma.image_regions.create({ data: { case_id: c, scene_id: s2, region_type: "area", x: 0.1, y: 0.1, w: 0.2, h: 0.2, clue_id: c2 } });
    await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: c1, unlock_scene_id: s2 } });
    await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: c2, unlock_scene_id: s1 } });
    // 3. a critical clue with no region; 4. a file inside a diary that is on no scene
    const crit = (await prisma.clues.create({ data: { case_id: c, code: "CL-MOTIVE", title: "motive" }, select: { clue_id: true } })).clue_id;
    await prisma.solution_clues.create({ data: { case_id: c, clue_id: crit, importance: "critical" } });
    const diary = (await prisma.clues.create({ data: { case_id: c, code: "BOOK-DIARY-01", title: "Diary" }, select: { clue_id: true } })).clue_id;
    await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "object", code: "E-07", title: "Diary page", container_clue_id: diary } });
    // 5. a confront rule with a person who cannot be interviewed (the victim)
    const victim = (await prisma.persons.create({ data: { case_id: c, code: "P-08", full_name: "The Victim", person_role: "victim", is_interrogable: false }, select: { person_id: true } })).person_id;
    const secret = (await prisma.statements.create({ data: { case_id: c, person_id: o.p, statement_type: "other", statement_text: "x", is_hidden_initially: true }, select: { statement_id: true } })).statement_id;
    await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "confront", trigger_clue_id: o.key, trigger_person_id: victim, unlock_statement_id: secret } });

    const expected = ["CIRCULAR_UNLOCK", "CIRCULAR_UNLOCK", "CONTAINER_NEVER_OPENED", "CRITICAL_CLUE_UNREACHABLE", "HIDDEN_WITHOUT_UNLOCK_RULE", "UNREACHABLE"];
    const r = await check(o);
    expect(r.status).toBe(200);
    expect(r.body.ready).toBe(false);
    expect(codesOf(r.body.problems)).toEqual(expected);
    expect(r.body.problems.find((p: any) => p.code === "UNREACHABLE").message).toMatch(/The Victim cannot be interviewed/);
    expect(r.body.problems.find((p: any) => p.code === "CIRCULAR_UNLOCK").chain.sort()).toEqual(["attic", "garage"]);

    const p = await publish(o);
    expect(p.status).toBe(422);
    expect(p.body.error.code).toBe("NOT_PUBLISHABLE");
    expect(codesOf(p.body.details)).toEqual(expected);
    expect(p.body.problems).toEqual(p.body.details.map((d: any) => d.message));
    expect(await status(o)).toBe("draft");
  });

  it("a hidden item reached only through the Forensic Lab is not ready (DEPENDS_ON_LAB)", T, async () => {
    const o = await readyCase("lab");
    const c = o.case;
    const ev = (await prisma.evidence_items.create({ data: { case_id: c, origin_type: "police", media_type: "image", code: "E-01", title: "Glove", file_url: "/media/pv-e.jpg" }, select: { evidence_id: true } })).evidence_id;
    const ra = (await prisma.image_regions.create({ data: { case_id: c, evidence_id: ev, region_type: "object", x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, select: { region_id: true } })).region_id;
    const rb = (await prisma.image_regions.create({ data: { case_id: c, scene_id: o.scene, region_type: "object", x: 0.6, y: 0.6, w: 0.2, h: 0.2 }, select: { region_id: true } })).region_id;
    const match = (await prisma.clues.create({ data: { case_id: c, code: "CL-MATCH", title: "match" }, select: { clue_id: true } })).clue_id;
    await prisma.comparison_rules.create({ data: { case_id: c, region_a_id: ra, region_b_id: rb, result_clue_id: match } });
    const hidden = (await prisma.police_observations.create({ data: { case_id: c, description: "Same glove", is_hidden_initially: true }, select: { observation_id: true } })).observation_id;
    await prisma.unlock_rules.create({ data: { case_id: c, trigger_type: "clue_found", trigger_clue_id: match, unlock_observation_id: hidden } });
    const r = await check(o);
    expect(codesOf(r.body.problems)).toEqual(["DEPENDS_ON_LAB"]);
    expect(r.body.problems[0].message).toMatch(/Forensic Lab \(not built yet\)/);
    expect((await publish(o)).status).toBe(422);
  });

  it("warnings do not block: a person who can be interviewed but has no personality or knowledge yet", T, async () => {
    const o = await readyCase("warn");
    await prisma.persons.create({ data: { case_id: o.case, code: "P-02", full_name: "Rania Saleh", person_role: "witness" } });
    const r = await check(o);
    expect(r.body.ready).toBe(true);
    expect(r.body.warnings).toContainEqual(expect.objectContaining({ code: "INTERVIEW_NOT_READY", message: expect.stringMatching(/Rania Saleh/) }));
    const p = await publish(o);
    expect(p.status).toBe(200);
    expect(p.body.warnings.map((w: any) => w.code)).toContain("INTERVIEW_NOT_READY");
  });
});

describe("who sees it", () => {
  it("a player gets 403 and no token 401 on publish-check and publish; a missing case is 404", T, async () => {
    const o = await readyCase("auth");
    expect((await check(o, player)).status).toBe(403);
    expect((await publish(o, player)).status).toBe(403);
    expect((await request(app).get(`/api/admin/cases/${o.case}/publish-check`)).status).toBe(401);
    expect((await request(app).get(`/api/admin/cases/999999999999/publish-check`).set(auth(admin))).status).toBe(404);
    expect(await status(o)).toBe("draft");
  });
});

describe("the database (v4.10) and the same moment", () => {
  it("a publish that skipped the checks is refused by the database; the publish step is not", T, async () => {
    const o = await readyCase("sql");
    await expect(prisma.cases.update({ where: { case_id: o.case }, data: { publish_status: "published" } }))
      .rejects.toThrow(/QD_NOT_A_DRAFT.*only be published by the publish step/);
    // the setting is for one case only, and for one transaction only
    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('qadiya.publish_checked', '1', true)`;
      await tx.cases.update({ where: { case_id: o.case }, data: { publish_status: "published" } });
    })).rejects.toThrow(/only be published by the publish step/);
    expect(await status(o)).toBe("draft");
    expect((await publish(o)).status).toBe(200);
  });

  it("a rule deleted while the publish runs: the publish sees the case either before or after, never half", T, async () => {
    for (const first of ["delete", "publish"] as const) {
      const o = await readyCase(`race-${first}`);
      const release = (() => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; })();
      const holding = (() => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; })();
      if (first === "delete") {
        // the admin deletes the only rule of the hidden report; the publish arrives while it is not committed
        const del = withDraftCase(o.case, async (tx) => {
          await tx.unlock_rules.delete({ where: { rule_id: o.rule } });
          holding.open();
          await release.p;
        });
        await holding.p;
        const pub = publish(o).then((r) => r);
        await new Promise((r) => setTimeout(r, 1500));
        release.open();
        await del;
        const r = await pub;
        expect(r.status).toBe(422);
        expect(codesOf(r.body.details)).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE"]);
        expect(await status(o)).toBe("draft");
      } else {
        const seen = (await request(app).get(`/api/admin/cases/${o.case}/game-rules`).set(auth(admin))).body.rules.find((r: any) => r.rule_id === String(o.rule));
        const [pub, del] = await Promise.all([
          publish(o),
          request(app).delete(`/api/admin/cases/${o.case}/unlock-rules/${o.rule}`).set(auth(admin)).set("If-Match", seen.version),
        ]);
        if (pub.status === 200) {
          expect(del.status).toBe(409);
          expect(await prisma.unlock_rules.count({ where: { rule_id: o.rule } })).toBe(1);
        } else {
          expect(del.status).toBe(204);
          expect(pub.status).toBe(422);
        }
      }
    }
  });
});
