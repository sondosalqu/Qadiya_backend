import { describe, it, expect } from "vitest";
import { solveReachability, type CaseGraph, type GItem, type GRegion, type GRule, type ItemKind } from "../../src/services/reachability.service.js";

/* Publish validation, without a database: small cases built by hand. */

let n = 0;
const id = () => String(++n);
function graph(): CaseGraph & {
  item(kind: ItemKind, o?: Partial<GItem>): GItem;
  person(hidden?: boolean, interrogable?: boolean): GItem;
  clue(code: string, password?: string): string;
  region(clueId: string | null, on: GRegion["on"], revealedText?: string): GRegion;
  rule(type: GRule["type"], clueId: string, target: GItem, personId?: string): GRule;
} {
  const g = { items: [], persons: [], clues: [], regions: [], rules: [], comparisons: [], criticalClueIds: [], knowledge: [] } as unknown as CaseGraph & Record<string, unknown>;
  return Object.assign(g, {
    item(kind: ItemKind, o: Partial<GItem> = {}) { const i: GItem = { kind, id: id(), code: `${kind[0].toUpperCase()}-${n}`, label: `${kind} ${n}`, hidden: false, ...o }; g.items.push(i); return i; },
    person(hidden = false, interrogable = true) { const p = (g as any).item("person", { hidden }); g.persons.push({ id: p.id, interrogable, hasPersonality: true }); return p; },
    clue(code: string, password?: string) {
      const c = { id: id(), code, container: code.startsWith("DEV-") ? "device" as const : code.startsWith("CCTV-") ? "cctv" as const : code.startsWith("BOOK-") ? "book" as const : code.startsWith("DOC-") ? "document" as const : null, password: password ?? null };
      g.clues.push(c); return c.id;
    },
    region(clueId: string | null, on: GRegion["on"], revealedText?: string) { const r = { id: id(), clueId, on, revealedText: revealedText ?? null }; g.regions.push(r); return r; },
    rule(type: GRule["type"], clueId: string, target: GItem, personId?: string) { const r = { id: id(), type, clueId, personId: personId ?? null, target: { kind: target.kind, id: target.id } }; g.rules.push(r); return r; },
  }) as any;
}
const codes = (r: ReturnType<typeof solveReachability>) => r.problems.map((p) => p.code).sort();

describe("reachable cases publish", () => {
  it("a chain: scene → clue → hidden evidence → its region on a device file → hidden person", () => {
    const g = graph();
    const scene = g.item("scene");
    const c1 = g.clue("CL-01");
    g.region(c1, { kind: "scene", id: scene.id });
    const usb = g.clue("DEV-USB-01");
    g.region(usb, { kind: "scene", id: scene.id });
    const file = g.item("evidence", { hidden: true, containerClueId: usb });
    g.rule("clue_found", c1, file);
    const c2 = g.clue("CL-02");
    g.region(c2, { kind: "evidence", id: file.id });                    // selected inside the opened USB file
    const suspect = g.person(true);
    g.rule("clue_found", c2, suspect);
    const r = solveReachability(g);
    expect(r.problems).toEqual([]);
    expect(r.reachable.now).toContain(`person:${suspect.id}`);
  });

  it("a confront rule fires with a person who can be interviewed and a clue a finding can be made with", () => {
    const g = graph();
    const scene = g.item("scene");
    const p = g.person();
    const c = g.clue("CL-01");
    g.region(c, { kind: "scene", id: scene.id });
    const report = g.item("report", { hidden: true });
    g.rule("confront", c, report, p.id);
    expect(solveReachability(g).problems).toEqual([]);
  });
});

describe("Part B that cannot be reached is refused", () => {
  it("a hidden item without any rule", () => {
    const g = graph();
    g.item("statement", { hidden: true, personIds: [g.person().id] });
    expect(codes(solveReachability(g))).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE"]);
  });

  it("a clue that has no region can never be found (an exhibit linked to it is not enough)", () => {
    const g = graph();
    const c = g.clue("CL-E04");
    const target = g.item("evidence", { hidden: true });
    g.rule("clue_found", c, target);
    const r = solveReachability(g);
    expect(codes(r)).toEqual(["UNREACHABLE"]);
    expect(r.problems[0].message).toMatch(/no region has this clue/);
  });

  it("a region on a scene that is itself never revealed", () => {
    const g = graph();
    const hiddenScene = g.item("scene", { hidden: true });
    const c = g.clue("CL-01");
    g.region(c, { kind: "scene", id: hiddenScene.id });
    g.rule("clue_found", c, g.item("observation", { hidden: true }));
    expect(codes(solveReachability(g))).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE", "UNREACHABLE"]);
  });

  it("two items that reveal each other: circular, with the chain", () => {
    const g = graph();
    const a = g.item("scene", { hidden: true, code: "garage" });
    const b = g.item("scene", { hidden: true, code: "attic" });
    const ca = g.clue("CL-A"); g.region(ca, { kind: "scene", id: a.id });
    const cb = g.clue("CL-B"); g.region(cb, { kind: "scene", id: b.id });
    g.rule("clue_found", ca, b);
    g.rule("clue_found", cb, a);
    const r = solveReachability(g);
    expect(codes(r)).toEqual(["CIRCULAR_UNLOCK", "CIRCULAR_UNLOCK"]);
    expect(r.problems[0].chain?.sort()).toEqual(["attic", "garage"]);
  });

  it("an item that waits for itself (a self loop)", () => {
    const g = graph();
    const a = g.item("scene", { hidden: true, code: "cellar" });
    const c = g.clue("CL-A"); g.region(c, { kind: "scene", id: a.id });
    g.rule("clue_found", c, a);
    expect(codes(solveReachability(g))).toEqual(["CIRCULAR_UNLOCK"]);
  });

  it("confront: the person cannot be interviewed, or is never shown, or only police evidence has the clue", () => {
    for (const make of [
      (g: ReturnType<typeof graph>) => g.person(false, false).id,                 // the victim
      (g: ReturnType<typeof graph>) => g.person(true, true).id,                   // hidden, nothing reveals her
    ]) {
      const g = graph();
      const scene = g.item("scene");
      const c = g.clue("CL-01"); g.region(c, { kind: "scene", id: scene.id });
      g.rule("confront", c, g.item("report", { hidden: true }), make(g));
      expect(codes(solveReachability(g))).toContain("UNREACHABLE");
    }
    const g = graph();
    const p = g.person();
    const c = g.clue("CL-E04");                                                     // only an exhibit: no region, no finding
    g.item("evidence", { code: "E-04" });
    g.rule("confront", c, g.item("report", { hidden: true }), p.id);
    const r = solveReachability(g);
    expect(codes(r)).toEqual(["UNREACHABLE"]);
    expect(r.problems[0].message).toMatch(/no finding can be made with clue CL-E04/);
  });

  it("a statement revealed by its rule but its author is never shown", () => {
    const g = graph();
    const scene = g.item("scene");
    const author = g.person(true);
    const c = g.clue("CL-01"); g.region(c, { kind: "scene", id: scene.id });
    g.rule("clue_found", c, g.item("statement", { hidden: true, personIds: [author.id] }));
    expect(codes(solveReachability(g))).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE", "LINKED_PERSON_NEVER_VISIBLE"]);
  });

  it("Part C is not an item: only the critical clues of the solution are checked", () => {
    const g = graph();
    const c = g.clue("CL-KEY");
    g.criticalClueIds.push(c);
    expect(codes(solveReachability(g))).toEqual(["CRITICAL_CLUE_UNREACHABLE"]);
    const scene = g.item("scene");
    g.region(c, { kind: "scene", id: scene.id });
    expect(solveReachability(g).problems).toEqual([]);
  });
});

describe("containers", () => {
  it("files of a container that is on no scene never open (Part A files too)", () => {
    const g = graph();
    const box = g.clue("BOOK-DIARY-01");
    g.item("evidence", { containerClueId: box });
    expect(codes(solveReachability(g))).toEqual(["CONTAINER_NEVER_OPENED"]);
  });

  it("a hidden file inside an opened container still needs its own rule", () => {
    const g = graph();
    const scene = g.item("scene");
    const cctv = g.clue("CCTV-CAM-01"); g.region(cctv, { kind: "scene", id: scene.id });
    g.item("evidence", { hidden: true, containerClueId: cctv });
    expect(codes(solveReachability(g))).toEqual(["HIDDEN_WITHOUT_UNLOCK_RULE"]);
  });

  it("opening a container fires its clue_found rules, but is not a finding for a confront", () => {
    const g = graph();
    const scene = g.item("scene");
    const dev = g.clue("DEV-LAPTOP-01"); g.region(dev, { kind: "scene", id: scene.id });
    g.rule("clue_found", dev, g.item("report", { hidden: true }));
    expect(solveReachability(g).problems).toEqual([]);
  });

  it("a locked device: a warning only when its password is in nothing the player can read", () => {
    const g = graph();
    const scene = g.item("scene");
    const dev = g.clue("DEV-LAPTOP-01", "Sesame42");
    g.region(dev, { kind: "scene", id: scene.id }, "Sesame42");
    g.item("evidence", { containerClueId: dev });
    expect(solveReachability(g).warnings.map((w) => w.code)).toEqual(["LOCKED_PASSWORD_NOT_FOUND"]);
    g.item("report", { text: "The note under the desk says: sesame42" });
    expect(solveReachability(g).warnings).toEqual([]);
  });

  it("an empty container without a region is only a warning", () => {
    const g = graph();
    g.clue("DEV-USB-09");
    expect(solveReachability(g).problems).toEqual([]);
    expect(solveReachability(g).warnings.map((w) => w.code)).toEqual(["CONTAINER_WITHOUT_REGION"]);
  });
});

describe("the Forensic Lab", () => {
  it.each([[true, []], [false, ["COMPARISON_WITHOUT_PICTURE", "CRITICAL_CLUE_UNREACHABLE", "UNREACHABLE"]]])("an item reached only through a comparison; both sides have an image: %s", (comparable, expected) => {
    const g = graph();
    const ev = g.item("evidence", { comparable: true });
    const post = g.item("post", { personIds: [g.person().id], comparable });
    const ra = g.region(null, { kind: "evidence", id: ev.id });
    const rb = g.region(null, { kind: "post", id: post.id });
    const c = g.clue("CL-MATCH");
    g.comparisons.push({ id: id(), regionA: ra.id, regionB: rb.id, clueId: c });
    const target = g.item("person", { hidden: true });
    g.persons.push({ id: target.id, interrogable: true, hasPersonality: true });
    g.rule("clue_found", c, target);
    g.criticalClueIds.push(c);
    const r = solveReachability(g);
    expect(codes(r)).toEqual(expected);
    expect(r.findableNow.includes(c)).toBe(comparable);
    expect(r.reachable.now.includes(`person:${target.id}`)).toBe(comparable);
  });
});

describe("warnings", () => {
  it("a rule that never fires while its target is reached another way", () => {
    const g = graph();
    const scene = g.item("scene");
    const c = g.clue("CL-01"); g.region(c, { kind: "scene", id: scene.id });
    const t = g.item("report", { hidden: true });
    g.rule("clue_found", c, t);
    g.rule("clue_found", g.clue("CL-NOWHERE"), t);
    const r = solveReachability(g);
    expect(r.problems).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toEqual(["DEAD_RULE"]);
  });

  it("interviews (until Mayar's check): no personality and no knowledge; an on_confront fact whose clue is never findable", () => {
    const g = graph();
    const p = g.person();
    g.persons[0].hasPersonality = false;
    expect(solveReachability(g).warnings.map((w) => w.code)).toEqual(["INTERVIEW_NOT_READY"]);
    g.knowledge.push({ id: id(), personId: p.id, disclosure: "on_confront", revealClueId: g.clue("CL-X") });
    expect(solveReachability(g).warnings.map((w) => w.code)).toEqual(["KNOWLEDGE_CLUE_UNREACHABLE"]);
  });
});
