import { z } from "zod";


const id = (label: string) =>
  z
    .string()
    .regex(/^\d+$/, `${label} must be a number`)
    .transform((v) => BigInt(v));

export const evidenceParamsSchema = z.object({ evidenceId: id("Evidence id") });

export const frameBodySchema = z.object({
  time: z.number().min(0).max(86400),
});
