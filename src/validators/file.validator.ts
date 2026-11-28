import { z } from "zod";

export const fileParamsSchema = z.object({
  evidenceId: z.string().regex(/^\d+$/, "File id must be a number"),
});

export const fileQuerySchema = z.object({
  u: z.string().regex(/^\d+$/),
  e: z.coerce.number().int().positive(),
  s: z.string().min(1).max(64),
  v: z.enum(["file", "thumb"]).default("file"),
});
