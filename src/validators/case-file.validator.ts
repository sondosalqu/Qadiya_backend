import { z } from "zod";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

export const caseParamsSchema = z.object({ caseId: numericId("caseId") });

export const personParamsSchema = z.object({ caseId: numericId("caseId"), personId: numericId("personId") });
