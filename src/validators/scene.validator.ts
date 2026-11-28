import { z } from "zod";

export const sceneParamsSchema = z.object({
  sceneId: z
    .string()
    .regex(/^\d+$/, "Scene id must be a number")
    .transform((v) => BigInt(v)),
});

export const listScenesQuerySchema = z.object({
  caseId: z.string().regex(/^\d+$/, "Case id must be a number").transform((v) => BigInt(v)),
});

export const inspectBodySchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  tolerance: z.number().min(0).max(1).default(0),
});

export type InspectInput = z.infer<typeof inspectBodySchema>;

// فتح جهاز مقفول
export const deviceParamsSchema = z.object({
  sceneId: z.string().regex(/^\d+$/, "Scene id must be a number").transform((v) => BigInt(v)),
  deviceId: z.string().regex(/^\d+$/, "Device id must be a number").transform((v) => BigInt(v)),
});

export const unlockBodySchema = z.object({
  password: z.string().trim().min(1, "Enter the password").max(100),
});