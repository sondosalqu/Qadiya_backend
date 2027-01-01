import { z } from "zod";
import { caseIdParamSchema } from "./cases.validator.js";

const id = (label: string) => z.string().regex(/^\d+$/, `${label} must be a number`).transform((v) => BigInt(v));

export const comparisonParamsSchema = caseIdParamSchema.extend({ ruleId: id("ruleId") });
export const clueParamsSchema = caseIdParamSchema.extend({ clueId: id("clueId") });

// POST /:caseId/comparison-rules and PUT /:caseId/comparison-rules/:ruleId
export const comparisonBodySchema = z.object({
  region_a_id: id("region_a_id"),
  region_b_id: id("region_b_id"),
  min_similarity: z.number().min(0.05).max(0.99).transform((v) => Math.round(v * 1000) / 1000),
  result_clue_id: id("result_clue_id"),
}).strict()
  .refine((r) => r.region_a_id !== r.region_b_id, { message: "Choose two different regions", path: ["region_b_id"] });
export type ComparisonInput = z.infer<typeof comparisonBodySchema>;

// POST /:caseId/clues — a clue the story file did not have (what a comparison proves). Its code is given by the server
export const clueBodySchema = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().max(2000).nullish().transform((v) => v || null),
  evidence_id: id("evidence_id").nullish().transform((v) => v ?? null),
}).strict();
export type ClueInput = z.infer<typeof clueBodySchema>;
