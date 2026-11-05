import { z } from "zod";
import { caseIdParamSchema } from "./cases.validator.js";

export { caseIdParamSchema };

// الـextraction نفسه بينفحص كامل بالـservice (importReadyExtractionSchema)، هون بس لازم يكون موجود
export const extractionBodySchema = z.object({
  extraction: z.record(z.string(), z.unknown(), { error: "extraction is required" }),
});

// /:caseId/media/:target/:id
export const mediaSlotParamsSchema = caseIdParamSchema.extend({
  target: z.enum(["cover", "person", "scene", "evidence", "post"]),
  id: z.string().regex(/^\d+$/, "id must be a number"),
});
