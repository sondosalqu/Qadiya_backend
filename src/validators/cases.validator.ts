import { z } from "zod";


export const caseIdParamSchema = z.object({
  caseId: z.string().regex(/^\d+$/, "caseId must be a number").transform((v) => BigInt(v)),
});