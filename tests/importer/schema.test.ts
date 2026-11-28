import { describe, it, expect } from "vitest";
import { importReadyExtractionSchema, casePackageSchema } from "../../src/importer/schema.js";
const P = (key: string, name: string) => ({ key, name, aliases: [], role: "suspect", status_label: null, age: null, occupation: null,
  relation_to_victim: null, bio: null, stated_alibi: null, hidden: false, source: "A2", confidence: 1 });
const E = (key: string) => ({ key, title: key, media_type: "object", description: null, collected_at: null, collected_location: null,
  description_parts: [], associated_person: null, expected_file: null, hidden: false, source: "A5", confidence: 1 });
const good = {
  case: { case_number: "QD-001", title: "T", case_type: "Homicide", priority: "high", incident_at: null, incident_location: null,
          victim: "P-01", official_status: null, file_reference: null },
  summaries: { short_description: null, summary_text: null, initial_brief: null },
  documents: [], reports: [], observations: [], statements: [],
  persons: [P("P-01", "Rami"), P("P-04", "Omar"), P("P-05", "Karim")],
  connections: [{ key: "P-04~P-05", person_a: "P-04", person_b: "P-05", label: "x", hidden: false, confidence: 1 }],
  scenes: [{ key: "main_hall", title: "Hall", description: null, expected_image_file: null, hidden: false, source: "A3" }],
  evidence: [E("E-13"), E("E-15"), E("E-21")],
  posts: [{ key: "POST-01", author: "P-04", platform: null, posted_at: null, location: null, caption: null, expected_image_file: null,
            image_description: null, tagged: ["P-05"], hidden: false, source: "A10" }],
  ground_truth: { narrative: "x", culprits: [{ person: "P-04", role: "m", charge: "c" }], eliminated: [], not_connected: [],
    timeline: [{ seq: 1, time: "23:07", event: "e", established_by: { kind: "evidence", key: "E-13" } }],
    principal_evidence: [{ refs: [{ kind: "evidence", key: "E-13" }, { kind: "evidence", key: "E-21" }], explanation: "x" }],
    corroborating_evidence: [],
    relationships: [{ from: "P-04", verb: "killed", to: { kind: "person", key: "P-01" }, evidence: "E-15" },
                    { from: "P-04", verb: "forged", to: { kind: "object", name: "the painting" }, evidence: null }] },
  clue_candidates: [{ key: "CL-E13-E21", title: "strap", refs: [{ kind: "evidence", key: "E-13" }, { kind: "evidence", key: "E-21" }], importance: "critical", reason: "r", confidence: 1 }],
  suggestions: { lies: [], reveals: [], lab_pairs: [] }, issues: [], unclassified: [],
};
const clone = () => JSON.parse(JSON.stringify(good));
const errors = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? [] : r.error!.issues.map((i) => i.message);

describe("import gate — reference integrity", () => {
  it("accepts a consistent extraction", () => {
    expect(importReadyExtractionSchema.safeParse(good).success).toBe(true);
  });
  it("rejects a missing Part C", () => {
    const x = clone(); x.ground_truth = null;
    expect(importReadyExtractionSchema.safeParse(x).success).toBe(false);
  });
  it.each([
    ["case.victim", (x: any) => { x.case.victim = "P-99"; }, "Unknown person key P-99"],
    ["connection", (x: any) => { x.connections[0].person_b = "P-77"; }, "Unknown person key P-77"],
    ["post tag", (x: any) => { x.posts[0].tagged = ["P-66"]; }, "Unknown person key P-66"],
    ["timeline", (x: any) => { x.ground_truth.timeline[0].established_by.key = "E-99"; }, "Unknown evidence key E-99"],
    ["principal evidence", (x: any) => { x.ground_truth.principal_evidence[0].refs[1] = { kind: "statement", key: "S07" }; }, "Unknown statement key S07"],
    ["relationship target", (x: any) => { x.ground_truth.relationships[0].to = { kind: "person", key: "P-55" }; }, "Unknown person key P-55"],
    ["duplicate key", (x: any) => { x.evidence.push(E("E-15")); }, "Duplicate key E-15"],
  ])("rejects a bad %s", (_name, mutate, message) => {
    const x = clone(); mutate(x);
    expect(errors(importReadyExtractionSchema.safeParse(x))).toContain(message);
  });
});

describe("case package — design must point to existing items", () => {
  it("reports every broken design reference", () => {
    const design = { settings: {}, characters: [{ person: "P-04", interrogable: true, personality: null, speaking_style: null,
        knowledge: [{ fact: "f", disclosure: "on_confront", truthful: false, reveal_clue: "CL-PARK" }] }],
      clues: [{ key: "CL-STRAP", title: "s", description: null, evidence: "E-21", importance: "critical" }],
      unlock_rules: [{ trigger: "clue_found", clue: "CL-STRAP", person: null, reveals: { kind: "scene", key: "workshop" }, notify_message: null }],
      regions: [{ key: "R-01", on: { kind: "post", key: "POST-02" }, type: "object", rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
        linked_evidence: "E-40", clue: "CL-NONE", observed_details: null, revealed_text: null, enhanced_file: null }],
      comparison_rules: [{ region_a: "R-01", region_b: "R-02", result_clue: "CL-STRAP" }] };
    expect(errors(casePackageSchema.safeParse({ extraction: good, design }))).toEqual([
      "Unknown clue key CL-PARK", "Unknown scene key workshop", "Unknown post key POST-02",
      "Unknown evidence key E-40", "Unknown clue key CL-NONE", "Unknown region key R-02",
    ]);
  });
});
