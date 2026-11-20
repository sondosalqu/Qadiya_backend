import { z } from "zod";

export const videoParamsSchema = z.object({
  evidenceId: z
    .string()
    .regex(/^\d+$/, "Video id must be a number")
    .transform((v) => BigInt(v)),
});

// الوقت بالثواني (مثلاً 7.4). الحد الأعلى بس عشان ما حدا يبعت رقم خرافي.
export const frameBodySchema = z.object({
  time: z.number().min(0, "Time can't be negative").max(86400),
});
