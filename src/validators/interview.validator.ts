import { z } from "zod";

const id = (name: string) =>
  z
    .string()
    .regex(/^\d+$/, `${name} must be a number`)
    .transform((v) => BigInt(v));

export const caseParamsSchema = z.object({ caseId: id("Case id") });
export const personParamsSchema = z.object({ caseId: id("Case id"), personId: id("Person id") });

export const askBodySchema = z.object({
  text: z.string().trim().min(1, "Write a question").max(500, "The question is too long"),
});

export const confrontBodySchema = z.object({
  finding_id: z.union([z.string(), z.number()]).transform((v, ctx) => {
    const s = String(v);
    if (!/^\d+$/.test(s)) {
      ctx.addIssue({ code: "custom", message: "Evidence id must be a number" });
      return z.NEVER;
    }
    return BigInt(s);
  }),
  text: z.string().trim().max(500, "The question is too long").default(""),
});

export const voiceParamsSchema = z.object({ messageId: id("Message id") });
export const voiceBodySchema = z.object({
  gender: z.enum(["male", "female"]).default("male"),
  mood: z.enum(["calm", "nervous", "angry", "defensive", "sad", "confessing"]).default("calm"),
});
