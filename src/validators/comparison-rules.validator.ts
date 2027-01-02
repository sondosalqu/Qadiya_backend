import { z } from "zod";
import { caseIdParamSchema } from "./cases.validator.js";

const id = (label: string) => z.string().regex(/^\d+$/, `${label} must be a number`).transform((v) => BigInt(v));

export const comparisonParamsSchema = caseIdParamSchema.extend({ ruleId: id("ruleId") });
export const clueParamsSchema = caseIdParamSchema.extend({ clueId: id("clueId") });

// a region drawn while making the pair: it is saved together with the pair, or not at all
const coord = z.number().min(0).max(1).transform((v) => Math.round(v * 1e5) / 1e5);
const newRegionSchema = z.object({
  kind: z.enum(["scene", "evidence", "post"]),
  id: id("id"),
  x: coord, y: coord,
  w: coord.refine((v) => v >= 0.01, "The region is too small"),
  h: coord.refine((v) => v >= 0.01, "The region is too small"),
  title: z.string().trim().max(200).default(""),
  min_overlap: z.number().min(0.05).max(0.95).default(0.3).transform((v) => Math.round(v * 100) / 100),
}).strict()
  .refine((r) => r.x + r.w <= 1.00001 && r.y + r.h <= 1.00001, "The region goes outside the picture")
  .transform((r) => ({ ...r, w: Math.min(r.w, 1 - r.x), h: Math.min(r.h, 1 - r.y) }));
export type NewRegionInput = z.infer<typeof newRegionSchema>;
const regionSchema = z.union([id("region"), newRegionSchema]);

// POST /:caseId/comparison-rules and PUT /:caseId/comparison-rules/:ruleId
// each region is the id of a saved one, or a new one: { kind, id, x, y, w, h, title, min_overlap }
export const comparisonBodySchema = z.object({
  region_a_id: regionSchema,
  region_b_id: regionSchema,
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
