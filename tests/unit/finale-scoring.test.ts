import { describe, it, expect } from "vitest";
import { kindOfVerb, meaningOf } from "../../src/services/finale/relations.js";
import { scoreConclusion, type PlayerEvent, type Solution, type Submission } from "../../src/services/finale/scoring.js";

/* The score of the final conclusion. Every number expected here is worked out by hand from the formulas
   written at the top of scoring.ts. */

const at = (h: number, m: number) => Date.UTC(2026, 0, 5, h, m);

/** one culprit "p1", an innocent "p2", the victim "p9" */
const solution = (over: Partial<Solution> = {}): Solution => ({
  weights: { people: 0.3, evidence: 0.25, timeline: 0.2, relationships: 0.15, efficiency: 0.1 },
  culprits: ["p1"],
  clues: [
    { id: "c1", importance: "critical", available: true }, { id: "c2", importance: "critical", available: true },
    { id: "s1", importance: "supporting", available: true }, { id: "s2", importance: "supporting", available: true },
    { id: "r1", importance: "red_herring", available: true },
  ],
  timeline: [
    { id: "t1", title: "Omar enters the gallery", seq: 1, at: at(20, 0), ref: "evidence:1", personIds: ["p1"], available: true },
    { id: "t2", title: "Omar strikes Rami", seq: 2, at: at(20, 30), ref: "evidence:2", personIds: ["p1", "p9"], available: true },
    { id: "t3", title: "Omar leaves the alley", seq: 3, at: at(21, 0), ref: "evidence:1", personIds: ["p1"], available: true },
  ],
  relationships: [{ id: "x1", from: "person:p1", to: "person:p9", verb: "killed", available: true }],
  initialPoints: 100,
  ...over,
});
const ev = (id: string, h: number, m: number, ref: string, personId: string | null = "p1", end: number | null = null, title = "My event"): PlayerEvent => ({ id, title, at: at(h, m), end, personId, refs: [ref] });
const perfect = (over: Partial<Submission> = {}): Submission => ({
  accused: ["p1"],
  findings: [["f1", "c1"], ["f2", "c2"], ["f3", "s1"], ["f4", "s2"]].map(([id, c]) => ({ id, clueIds: [c] })),
  events: [ev("e1", 20, 0, "evidence:1"), ev("e2", 20, 30, "evidence:2"), ev("e3", 21, 0, "evidence:1")],
  connections: [{ id: "k1", from: ["person:p1"], to: ["person:p9"], type: "custom", label: "killed" }],
  pointsRemaining: 100,
  ...over,
});
const parts = (s: ReturnType<typeof scoreConclusion>) => Object.fromEntries(Object.entries(s.parts).map(([k, v]) => [k, v.score]));

describe("people", () => {
  it("everything right is 100 and a success", () => {
    const s = scoreConclusion(solution(), perfect());
    expect(parts(s)).toEqual({ people: 100, evidence: 100, timeline: 100, relationships: 100, efficiency: 100 });
    expect([s.overall, s.outcome, s.reasons, s.ceiling]).toEqual([100, "success", [], null]);
  });

  it("a wrong accusation has a ceiling, however good the rest is, and saving points is worth nothing", () => {
    const s = scoreConclusion(solution(), perfect({ accused: ["p2"] }));
    expect(parts(s)).toEqual({ people: 0, evidence: 100, timeline: 100, relationships: 100, efficiency: 0 });
    expect([s.weighted, s.overall, s.ceiling, s.outcome]).toEqual([60, 40, 40, "wrong"]);
    expect(s.people).toEqual({ correct: [], innocent: ["p2"], missed: ["p1"] });
  });

  it("two culprits: both, one of them, and one of them with an innocent", () => {
    const two = solution({ culprits: ["p1", "p3"] });
    expect(scoreConclusion(two, perfect({ accused: ["p1", "p3"] })).outcome).toBe("success");
    const one = scoreConclusion(two, perfect({ accused: ["p1"] }));
    expect([one.parts.people.score, one.outcome, one.reasons, one.overall]).toEqual([50, "partial", ["missing_culprit"], 75]);
    const mixed = scoreConclusion(two, perfect({ accused: ["p1", "p2"] }));
    expect([mixed.parts.people.score, mixed.outcome, mixed.reasons]).toEqual([33.33, "partial", ["missing_culprit", "innocent_accused"]]);
  });

  it("accusing everybody never pays", () => {
    const all = scoreConclusion(solution(), perfect({ accused: ["p1", "p2", "p3", "p4", "p5"] }));
    expect([all.parts.people.score, all.outcome, all.overall]).toEqual([20, "wrong", 40]);
  });
});

describe("evidence", () => {
  const E = (findings: Submission["findings"], sol = solution()) => scoreConclusion(sol, perfect({ findings }));
  const f = (id: string, ...clueIds: string[]) => ({ id, clueIds });

  it("the same clue saved twice counts once", () => {
    const s = E([f("f1", "c1"), f("f2", "c1"), f("f3", "c1")]);
    expect(s.parts.evidence.score).toBe(40);                                  // 80% × 1/2
    expect(s.evidence.verdicts.map((v) => v.verdict)).toEqual(["critical", "duplicate", "duplicate"]);
    expect(s.evidence.missed).toEqual(["c2", "s1", "s2"]);
  });

  it("a red herring takes 20 points, an irrelevant finding takes none, and it never goes below 0", () => {
    expect(E([f("f1", "c1"), f("f2", "c2"), f("f3", "s1"), f("f4", "r1")]).parts.evidence.score).toBe(70);  // 80 + 10 - 20
    expect(E([f("f1", "c1"), f("f2", "c2"), f("f3", "s1"), f("f4")]).parts.evidence.score).toBe(90);
    expect(E([f("f1", "r1"), f("f2")]).parts.evidence.score).toBe(0);
  });

  it("the right culprit with weak evidence is partial, not success", () => {
    const s = E([f("f1", "c1"), f("f2", "s1")]);
    expect([s.parts.evidence.score, s.outcome, s.reasons]).toEqual([50, "partial", ["weak_evidence"]]);
  });

  it("a clue nobody can collect is not counted against the player, and counts if he did have it", () => {
    const lab = solution({ clues: [{ id: "c1", importance: "critical", available: true }, { id: "lab", importance: "critical", available: false }] });
    const without = E([f("f1", "c1"), f("f2")], lab);
    expect([without.parts.evidence.score, without.evidence.missed, without.evidence.notCollectable]).toEqual([100, [], ["lab"]]);
    expect(E([f("f1", "lab"), f("f2")], lab).parts.evidence.score).toBe(50);
  });

  it("more critical clues than places: five of them are a full score", () => {
    const many = solution({ clues: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, importance: "critical" as const, available: true })) });
    expect(E([0, 1, 2, 3, 4].map((i) => f(`f${i}`, `c${i}`)), many).parts.evidence.score).toBe(100);
  });
});

describe("timeline", () => {
  const T = (events: PlayerEvent[], sol = solution()) => scoreConclusion(sol, perfect({ events }));
  const good = perfect().events;

  it("the right events in the wrong order lose only the order", () => {
    const s = T([good[2], good[1], good[0]]);
    expect([s.timeline.matches.length, s.timeline.order, s.parts.timeline.score]).toEqual([3, 0, 75]);
    expect(T([good[1], good[0], good[2]]).parts.timeline.score).toBe(91.67);  // 2 of 3 pairs right
  });

  const one = solution({ timeline: [solution().timeline[1]] });              // t2: 20:30, evidence:2, "Omar strikes Rami"
  const said = (title: string, h = 20, m = 30, ref = "evidence:2", who: string | null = "p1") => T([ev("e", h, m, ref, who, null, title)], one).parts.timeline.score;

  it("time: within 10 minutes full, within 30 half, later it is not that event", () => {
    expect([said("x", 20, 40), said("x", 21, 0), said("x", 21, 1)]).toEqual([100, 85, 0]);
  });

  it("the right person at the right minute, from another record, is not the event", () => {
    expect(said("Omar strikes Rami", 20, 30, "evidence:7")).toBe(0);
  });

  it("another act is not the event, even with the same exhibit, minute and person", () => {
    expect([said("Omar leaves the alley"), said("Omar calls Karim"), said("Omar did not strike Rami")]).toEqual([0, 0, 0]);
    expect([said("Omar kills Rami"), said("The murder"), said("What happened in the gallery")]).toEqual([100, 100, 100]);
  });

  it("naming somebody else is not the event; naming nobody loses the person only", () => {
    expect([said("x", 20, 30, "evidence:2", "p2"), said("x", 20, 30, "evidence:2", null)]).toEqual([0, 70]);
  });

  it("one true event is counted once, however many times the player writes it", () => {
    const s = T(Array.from({ length: 3 }, (_, i) => ev(`e${i}`, 20, 30, "evidence:2")), one);
    expect([s.timeline.matches.length, s.timeline.extra.length, s.parts.timeline.score]).toEqual([1, 2, 100]);
  });

  it("no full success without the story: right culprit and evidence, timeline 0", () => {
    const s = T([]);
    expect([s.parts.people.score, s.parts.evidence.score, s.parts.timeline.score, s.outcome, s.reasons]).toEqual([100, 100, 0, "partial", ["weak_timeline"]]);
    expect(T([], solution({ timeline: solution().timeline.map((t) => ({ ...t, available: false })) })).outcome).toBe("success");   // nothing to rebuild
  });

  it("one exhibit proves two events: each player event is used once, for the nearer one", () => {
    const s = T([good[0]]);
    expect(s.timeline.matches.map((m) => m.solutionId)).toEqual(["t1"]);
    expect(s.parts.timeline.score).toBe(25);                                  // 75% × 1/3, no pair to order
  });

  it("a huge range or a pile of events does not help", () => {
    expect(T([ev("e", 12, 0, "evidence:2", "p1", at(23, 59))], one).parts.timeline.score).toBe(0);   // judged by its middle, 18:00
    const pile = [...good, ...Array.from({ length: 9 }, (_, i) => ev(`z${i}`, 3, i, "evidence:9", null))];
    expect(T(pile).parts.timeline.score).toBe(47.5);                          // 75% × 3/10 + 25%
  });

  it("an event with no time or no named person is graded on what it has", () => {
    const s = T([ev("e", 5, 0, "evidence:1", null)], solution({ timeline: [{ id: "t", title: "Something", seq: 1, at: null, ref: "evidence:1", personIds: [], available: true }] }));
    expect(s.parts.timeline.score).toBe(100);
  });

  it("no timeline to compare: the part is not graded and its weight goes to the others", () => {
    const s = T([], solution({ timeline: [] }));
    expect([s.parts.timeline.score, s.overall]).toEqual([null, 100]);
  });
});

describe("relationships", () => {
  const R = (type: string, label: string | null, back = false, sol = solution()) => {
    const [from, to] = back ? [["person:p9"], ["person:p1"]] : [["person:p1"], ["person:p9"]];
    return scoreConclusion(sol, perfect({ connections: [{ id: "k", from, to, type, label }] })).parts.relationships.score;
  };

  it("the right two people with the wrong type is half, never full", () => {
    expect([R("custom", "killed"), R("custom", "attacked or killed"), R("custom", "paid"), R("seen_with", null), R("related_to", null)]).toEqual([100, 100, 50, 50, 50]);
  });
  it("direction counts, and “was killed by” reads from the other end", () => {
    expect([R("custom", "killed", true), R("custom", "was killed by", true), R("custom", "was killed by")]).toEqual([50, 100, 50]);
  });
  it("a label that says everything, or denies it, says nothing", () => {
    expect([R("custom", "killed helped paid"), R("custom", "never killed"), R("custom", "?")]).toEqual([50, 50, 50]);
  });
  it("a verb the list has no kind for is not graded, and does not hurt", () => {
    const s = scoreConclusion(solution({ relationships: [{ id: "x", from: "person:p1", to: "person:p9", verb: "hypnotised", available: true }] }), perfect());
    expect([s.parts.relationships.score, s.relationships.notGraded, s.overall]).toEqual([null, ["x"], 100]);
  });
  it("guessing many connections lowers the score", () => {
    const extra = ["p2", "p3", "p4"].map((p) => ({ id: p, from: ["person:p1"], to: [`person:${p}`], type: "custom", label: "killed" }));
    expect(scoreConclusion(solution(), perfect({ connections: [...perfect().connections, ...extra] })).parts.relationships.score).toBe(25);
  });
  it("reads the verbs of the case files, and both sides meet", () => {
    const verbs = { killed: "harmed", murdered: "harmed", poisoned: "harmed", assisted: "helped", helped: "helped", paid: "paid", forged: "forged", altered: "forged",
      organized: "delivered", "sold the pesticide to": "delivered", delivered: "delivered", removed: "took", discovered: "discovered", informed: "informed", "owed money to": "owed" };
    for (const [v, kind] of Object.entries(verbs)) {
      expect(kindOfVerb(v), v).toBe(kind);
      expect(meaningOf("custom", v).kinds, v).toEqual([kind]);
    }
  });
});

describe("weights and efficiency", () => {
  it("uses the weights of the case", () => {
    const w = { people: 0.1, evidence: 0.1, timeline: 0.1, relationships: 0.6, efficiency: 0.1 };
    expect(scoreConclusion(solution({ weights: w }), perfect({ connections: [] })).overall).toBe(40);
    expect(scoreConclusion(solution(), perfect({ connections: [] })).overall).toBe(85);
  });
  it("efficiency is the points left, against the case's own start", () => {
    expect(scoreConclusion(solution({ initialPoints: 200 }), perfect({ pointsRemaining: 50 })).parts.efficiency.score).toBe(25);
  });
  it("the same submission always gives the same result", () => {
    expect(scoreConclusion(solution(), perfect())).toEqual(scoreConclusion(solution(), perfect()));
  });
});
