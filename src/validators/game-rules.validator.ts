import { z } from "zod";
import { caseIdParamSchema } from "./cases.validator.js";

const id = (label: string) => z.string().regex(/^\d+$/, `${label} must be a number`).transform((v) => BigInt(v));

export const TARGET_KINDS = ["person", "evidence", "statement", "report", "observation", "post", "scene", "connection"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

// /:caseId/unlock-rules/:ruleId
export const ruleParamsSchema = caseIdParamSchema.extend({ ruleId: id("ruleId") });

// PUT /:caseId/points — every value is given (no partial update, no guessed default)
export const pointsBodySchema = z.object({
  initial_points: z.number().int().min(1).max(10_000),
  cost_start_interview: z.number().int().min(0).max(1_000),
  cost_confront: z.number().int().min(0).max(1_000),
  cost_visual_comparison: z.number().int().min(0).max(1_000),
  cost_advanced_enhance: z.number().int().min(0).max(1_000),
}).strict();
export type PointsInput = z.infer<typeof pointsBodySchema>;

// POST /:caseId/unlock-rules and PUT /:caseId/unlock-rules/:ruleId
//   clue_found: finding the clue reveals the target           (no person)
//   confront:   confronting the person with that clue reveals it (the person is required)
export const ruleBodySchema = z.object({
  trigger_type: z.enum(["clue_found", "confront"]),
  trigger_clue_id: id("trigger_clue_id"),
  trigger_person_id: id("trigger_person_id").nullish().transform((v) => v ?? null),
  target: z.object({ kind: z.enum(TARGET_KINDS), id: id("target.id") }).strict(),
  notify_message: z.string().trim().max(255).nullish().transform((v) => (v ? v : null)),
}).strict()
  .refine((r) => r.trigger_type !== "confront" || r.trigger_person_id !== null,
    { message: "A confront rule needs the person who is confronted", path: ["trigger_person_id"] })
  .refine((r) => r.trigger_type !== "clue_found" || r.trigger_person_id === null,
    { message: "A clue_found rule has no person (finding the clue is enough)", path: ["trigger_person_id"] });
export type RuleInput = z.infer<typeof ruleBodySchema>;
