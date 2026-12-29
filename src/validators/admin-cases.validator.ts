import { z } from "zod";
import { caseIdParamSchema } from "./cases.validator.js";

export { caseIdParamSchema };

// GET / lists the drafts; there is no other list yet
export const caseListQuerySchema = z.object({ status: z.literal("draft").default("draft") });

// الـextraction نفسه بينفحص كامل بالـservice (importReadyExtractionSchema)، هون بس لازم يكون موجود
export const extractionBodySchema = z.object({
  extraction: z.record(z.string(), z.unknown(), { error: "extraction is required" }),
  original: z.unknown().optional(),                         // the signed original of the preview; checked by import-original.service
});
// the changes the admin confirmed, and the fingerprint of the case they were shown for
export const commitBodySchema = extractionBodySchema.extend({
  approvals: z.object({ fingerprint: z.string().max(100), items: z.array(z.string().max(100)).max(20_000) }).optional(),
});

// /:caseId/media/:target/:id
export const mediaSlotParamsSchema = caseIdParamSchema.extend({
  target: z.enum(["cover", "person", "scene", "evidence", "post"]),
  id: z.string().regex(/^\d+$/, "id must be a number"),
});
