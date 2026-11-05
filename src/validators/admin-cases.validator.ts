import { z } from "zod";

export { caseIdParamSchema } from "./cases.validator.js";

// الـextraction نفسه بينفحص كامل بالـservice (importReadyExtractionSchema)، هون بس لازم يكون موجود
export const extractionBodySchema = z.object({
  extraction: z.record(z.string(), z.unknown(), { error: "extraction is required" }),
});
