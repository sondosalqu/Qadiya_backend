import { z } from "zod";

const id = (label: string) =>
  z
    .string()
    .regex(/^\d+$/, `${label} must be a number`)
    .transform((v) => BigInt(v));

export const caseParamsSchema = z.object({ caseId: id("Case id") });
export const ruleParamsSchema = z.object({ ruleId: id("Rule id") });

const coord = z.number().min(0).max(1).transform((v) => Math.round(v * 1e5) / 1e5);

const boxSchema = z
  .object({
    x: coord,
    y: coord,
    w: coord.refine((v) => v >= 0.01, "The area is too small"),
    h: coord.refine((v) => v >= 0.01, "The area is too small"),
  })
  .refine((b) => b.x + b.w <= 1.00001 && b.y + b.h <= 1.00001, "The area goes outside the image")
  .transform((b) => ({ ...b, w: Math.min(b.w, 1 - b.x), h: Math.min(b.h, 1 - b.y) }));

const sideSchema = z.union([
  z.object({ region_id: id("Region id") }),
  z.object({
    source: z.object({ kind: z.enum(["scene", "evidence", "post"]), id: id("Source id") }),
    box: boxSchema,
    title: z.string().trim().max(200).default(""),
    min_overlap: z.number().min(0.05).max(0.95).default(0.3),
  }),
]);

const similarity = z.number().min(0).max(1).transform((v) => Math.round(v * 1000) / 1000);

export const createRuleSchema = z.object({
  a: sideSchema,
  b: sideSchema,
  min_similarity: similarity,
  result_clue_id: id("Clue id"),
});

export const updateRuleSchema = z
  .object({
    min_similarity: similarity.optional(),
    result_clue_id: id("Clue id").optional(),
  })
  .refine((v) => v.min_similarity !== undefined || v.result_clue_id !== undefined, "Nothing to change");

export type SideInput = z.infer<typeof sideSchema>;
export type CreateRuleInput = z.infer<typeof createRuleSchema>;
export type UpdateRuleInput = z.infer<typeof updateRuleSchema>;
