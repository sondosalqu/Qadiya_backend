import { z } from "zod";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

// interview messages are a source in the schema too, but interrogation is not built yet
export const SOURCE_KINDS = ["evidence", "statement", "report", "observation"] as const;
export const PRECISIONS = ["exact", "approx", "range"] as const;
export const CLAIM_STATUSES = ["documented", "claim"] as const;

export const caseParams = z.object({ caseId: numericId("caseId") });
export const eventParams = z.object({ caseId: numericId("caseId"), eventId: numericId("eventId") });
export const conflictParams = z.object({ caseId: numericId("caseId"), conflictId: numericId("conflictId") });

// "2026-10-14T22:30:00+03:00" (the web sends Asia/Hebron time with its offset) or "...Z"
const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const refId = z.string().regex(/^\d{1,18}$/, "must be a number").transform((v) => BigInt(v));

const timeFields = {
  event_time: instant,
  time_precision: z.enum(PRECISIONS).default("exact"),
  event_time_end: instant.nullable().optional(),
};

/** range needs an end at or after the start; exact / approx have no end */
function checkTimes(b: { time_precision?: string; event_time?: Date; event_time_end?: Date | null }, ctx: z.RefinementCtx) {
  if (b.time_precision === "range") {
    if (!b.event_time_end) ctx.addIssue({ code: "custom", path: ["event_time_end"], message: "A time range needs an end" });
    else if (b.event_time && b.event_time_end < b.event_time) ctx.addIssue({ code: "custom", path: ["event_time_end"], message: "The end is before the start" });
  } else if (b.time_precision !== undefined && b.event_time_end) {
    ctx.addIssue({ code: "custom", path: ["event_time_end"], message: "Only a time range has an end" });
  }
}

// progress_id is never accepted from the request: .strict() refuses any field not listed here
export const createEventBody = z.object({
  source: z.object({ kind: z.enum(SOURCE_KINDS), ref_id: refId }).strict(),
  ...timeFields,
  title: z.string().trim().min(1, "An event needs a title").max(200),
  description: z.string().max(5_000).nullable().optional(),
  claim_status: z.enum(CLAIM_STATUSES).optional(),        // a statement is always a claim
  linked_person_id: refId.nullable().optional(),
}).strict().superRefine(checkTimes);

// the source never changes (the database refuses it too)
export const updateEventBody = z.object({
  event_time: instant.optional(),
  time_precision: z.enum(PRECISIONS).optional(),
  event_time_end: instant.nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(5_000).nullable().optional(),
  claim_status: z.enum(CLAIM_STATUSES).optional(),
  linked_person_id: refId.nullable().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, "Nothing to update");

export const createConflictBody = z.object({
  event_a_id: refId,
  event_b_id: refId,
  note: z.string().max(2_000).nullable().optional(),
}).strict().refine((b) => b.event_a_id !== b.event_b_id, "Pick two different events");

export type CreateEventInput = z.infer<typeof createEventBody>;
export type UpdateEventInput = z.infer<typeof updateEventBody>;
export type CreateConflictInput = z.infer<typeof createConflictBody>;
