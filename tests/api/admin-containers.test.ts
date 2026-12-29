import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { makeCaseReachable, purgeTestCases } from "./fixtures.js";
import { commitConfirmed } from "./import-helpers.js";
import { signOriginal } from "../../src/services/import-original.service.js";
import { signToken } from "../../src/utils/jwt.js";
import { extractCase } from "../../src/importer/extract.js";

/* Containers in the import (commit) and the publish checks, against the real database.
   Uses the official example case: its diary E-06 holds the page E-07 (BOOK-DIARY-01).
   The test adds a CCTV system on E-02 holding the video E-03.
   Everything this file writes (a temporary admin and a TEST-CNT-… case) is deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const T = { timeout: 90_000 };

let userId: bigint;
let admin: string;
let extraction: any;
let read: any;                             // as the reader made it
let caseId: bigint;
// the case this file made. Never undefined in a where: Prisma drops an undefined filter, and the
// update would then reach every case in the shared database (that happened once with -t).
const ours = () => {
  if (typeof caseId !== "bigint") throw new Error("The commit test did not run: no case of ours to change");
  return caseId;
};
const auth = () => ({ Authorization: `Bearer ${admin}` });
const publish = () => request(app).post(`/api/admin/cases/${caseId}/publish`).set(auth());

beforeAll(async () => {
  const u = await prisma.users.create({
    data: { full_name: "Containers Test", username: `cnt_test_${RUN.toLowerCase()}`, email: `cnt_test_${RUN.toLowerCase()}@test.local`,
            password_hash: "not-a-real-hash", role: "admin", email_verified_at: new Date() },
    select: { user_id: true },
  });
  userId = u.user_id;
  admin = signToken({ sub: String(userId), role: "admin" });

  const x = await extractCase(readFileSync("tests/importer/template/QADIYA_Case_Example.docx"));
  read = x;
  extraction = {
    ...x,
    case: { ...x.case, case_number: `TEST-CNT-${RUN}` },
    evidence: x.evidence.map((e) => (e.key === "E-03" ? { ...e, found_in: "E-02" } : e)),
    containers: [...x.containers, { key: "CCTV-CAM-01", evidence: "E-02", kind: "cctv", subtype: "CAM", confidence: 1 }],
  };
}, 120_000);

afterAll(async () => {
  await purgeTestCases({ numbers: [`TEST-CNT-${RUN}`] });   // published by the test
  if (userId) await prisma.users.delete({ where: { user_id: userId } });
}, 60_000);

describe("commit with containers", () => {
  it("is accepted and saved", T, async () => {
    const r = await commitConfirmed(app, admin, signOriginal(read, userId), extraction);
    expect(r.status).toBe(201);
    caseId = BigInt(r.body.caseId);
    expect(r.body.counts).toMatchObject({ containers: 2, evidence_in_containers: 2 });
  });

  it("people get their code, and every display_order starts at 1", T, async () => {
    const people = await prisma.persons.findMany({ where: { case_id: ours() }, orderBy: { display_order: "asc" }, select: { code: true, display_order: true } });
    expect(people.map((p) => p.code)).toEqual(extraction.persons.map((p: any) => p.key));
    expect(people.map((p) => p.display_order)).toEqual(people.map((_, i) => i + 1));
    for (const table of ["evidence_items", "statements", "crime_scenes", "police_reports"] as const) {
      const first = await (prisma[table] as any).findFirst({ where: { case_id: ours() }, orderBy: { display_order: "asc" }, select: { display_order: true } });
      expect(first?.display_order ?? 1, table).toBe(1);
    }
  });

  it("each container is one clue: its code, the exhibit's title, the exhibit itself; a clue_candidate with that code is the same clue", T, async () => {
    const clue = async (code: string) => prisma.clues.findFirstOrThrow({
      where: { case_id: ours(), code }, select: { clue_id: true, title: true, evidence_items: { select: { code: true, title: true } } },
    });
    const diary = await clue("BOOK-DIARY-01");
    expect(diary.evidence_items?.code).toBe("E-06");
    expect(diary.title).toBe(diary.evidence_items?.title);
    expect(await prisma.clues.count({ where: { case_id: ours(), code: "BOOK-DIARY-01" } })).toBe(1);
    // its importance (from the clue_candidate with the same code) is in the solution
    const imp = await prisma.solution_clues.findUniqueOrThrow({ where: { case_id_clue_id: { case_id: ours(), clue_id: diary.clue_id } } });
    expect(imp.importance).toBe("supporting");

    const cctv = await clue("CCTV-CAM-01");
    expect(cctv.evidence_items?.code).toBe("E-02");
    expect(await prisma.solution_clues.count({ where: { case_id: ours(), clue_id: cctv.clue_id } })).toBe(0);    // not in the solution
  });

  it("an exhibit Found In a container points to its clue, and keeps its place in collected_location", T, async () => {
    const e = await prisma.evidence_items.findMany({
      where: { case_id: ours(), code: { in: ["E-07", "E-03", "E-01"] } },
      select: { code: true, collected_location: true, clues_evidence_items_container_clue_idToclues: { select: { code: true } } },
    });
    const by = new Map(e.map((x) => [x.code, x]));
    expect(by.get("E-07")!.clues_evidence_items_container_clue_idToclues?.code).toBe("BOOK-DIARY-01");
    expect(by.get("E-07")!.collected_location).toBe(extraction.evidence.find((x: any) => x.key === "E-07").collected_location);
    expect(by.get("E-03")!.clues_evidence_items_container_clue_idToclues?.code).toBe("CCTV-CAM-01");
    expect(by.get("E-01")!.clues_evidence_items_container_clue_idToclues).toBeNull();
  });

  it("no clue is made for the other exhibits: only the containers and the clue_candidates", T, async () => {
    const codes = (await prisma.clues.findMany({ where: { case_id: ours() }, select: { code: true } })).map((c) => c.code).sort();
    const expected = new Set<string>([...extraction.containers.map((c: any) => c.key), ...extraction.clue_candidates.map((c: any) => c.key)]);
    expect(codes).toEqual([...expected].sort());
  });
});

describe("publish with containers", () => {
  beforeAll(async () => {
    // the files publish already requires (scenes, image and video exhibits)
    await prisma.crime_scenes.updateMany({ where: { case_id: ours() }, data: { image_url: "/media/scene.jpg" } });
    await prisma.evidence_items.updateMany({ where: { case_id: ours(), media_type: { in: ["image", "video"] } }, data: { file_url: "/media/file.bin" } });
  }, 60_000);

  it("a CCTV system with no video in it is an error", T, async () => {
    await prisma.evidence_items.updateMany({ where: { case_id: ours(), code: "E-03" }, data: { container_clue_id: null } });
    const r = await publish();
    expect(r.status).toBe(422);
    expect(r.body.problems).toContain("CCTV CCTV-CAM-01 has no video in it");
  });

  it("with its video it is still refused (3.5): hidden items without a rule and files of containers that never open", T, async () => {
    const cctv = await prisma.clues.findFirstOrThrow({ where: { case_id: ours(), code: "CCTV-CAM-01" }, select: { clue_id: true } });
    await prisma.evidence_items.updateMany({ where: { case_id: ours(), code: "E-03" }, data: { container_clue_id: cctv.clue_id } });

    const r = await publish();
    expect(r.status).toBe(422);
    expect(r.body.problems).not.toContain("CCTV CCTV-CAM-01 has no video in it");
    const d = r.body.details as { code: string; message: string; item_code?: string }[];
    expect(d).toContainEqual(expect.objectContaining({ code: "HIDDEN_WITHOUT_UNLOCK_RULE", message: "hidden evidence E-05 Shoes with flour and blood on the soles has no unlock rule that reveals it" }));
    // every Part B item of the file is listed (none has a rule yet)
    expect(d.filter((x) => x.code === "HIDDEN_WITHOUT_UNLOCK_RULE").length)
      .toBe(extraction.evidence.filter((e: any) => e.hidden).length + extraction.statements.filter((s: any) => s.hidden).length
          + extraction.reports.filter((x: any) => x.hidden).length + extraction.persons.filter((p: any) => p.hidden).length
          + extraction.posts.filter((p: any) => p.hidden).length + extraction.scenes.filter((s: any) => s.hidden).length
          + extraction.observations.filter((o: any) => o.hidden).length + extraction.connections.filter((c: any) => c.hidden).length);
    // the CCTV video and the diary page are inside containers that have no region on a scene: never opened
    expect(d.filter((x) => x.code === "CONTAINER_NEVER_OPENED").map((x) => x.item_code).sort()).toEqual(["E-03", "E-07"]);
    expect((await prisma.cases.findUniqueOrThrow({ where: { case_id: ours() } })).publish_status).toBe("draft");
  });

  it("once every container has a region and every Part B item a rule, it publishes", T, async () => {
    await makeCaseReachable(ours());
    const r = await publish();
    expect(r.status, JSON.stringify(r.body).slice(0, 600)).toBe(200);
    expect(r.body.publish_status).toBe("published");
  });
});
