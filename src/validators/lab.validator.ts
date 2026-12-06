import { z } from "zod";

const id = (name: string) =>
  z
    .union([z.string(), z.number()])
    .transform((v, ctx) => {
      const s = String(v);
      if (!/^\d+$/.test(s)) {
        ctx.addIssue({ code: "custom", message: `${name} must be a number` });
        return z.NEVER;
      }
      return BigInt(s);
    });

const unit = z.number().min(0).max(1);

const boxSchema = z.object({ x: unit, y: unit, w: unit.positive(), h: unit.positive() });

const sourceSchema = z.object({
  kind: z.enum(["evidence", "post"]),
  id: id("Source id"),
  time: z.number().min(0).max(36000).optional(),
  box: boxSchema.optional(),
});

export const compareBodySchema = z.object({
  a: sourceSchema,
  b: sourceSchema,
  mode: z.enum(["match", "change"]).optional(),
});

export const labCaseParamsSchema = z.object({
  caseId: z.string().regex(/^\d+$/, "Case id must be a number").transform((v) => BigInt(v)),
});

export const comparisonParamsSchema = labCaseParamsSchema.extend({
  comparisonId: z.string().regex(/^\d+$/, "Comparison id must be a number").transform((v) => BigInt(v)),
});

export type LabSource = z.infer<typeof sourceSchema>;
export type CompareBody = z.infer<typeof compareBodySchema>;
