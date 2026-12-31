import { z } from "zod";
import { DRAFT_SCENES } from "../services/finale/lines.js";
import { MAX_CONNECTIONS, MAX_FINDINGS } from "../services/finale/scoring.js";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

export const MAX_ACCUSED = 10;
export const MAX_EVENTS = 20;

export const caseParams = z.object({ caseId: numericId("caseId") });

const ids = (name: string, max: number) =>
  z.array(numericId(name)).max(max, `At most ${max}`).refine((v) => new Set(v).size === v.length, "The same one is chosen twice");

// progress_id, scores and confrontations are never accepted from the request: .strict() refuses any other field.
// A field that is not sent keeps what is saved.
export const saveDraftBody = z.object({
  scene: z.enum(DRAFT_SCENES).optional(),
  reasoning_text: z.string().max(5_000).optional(),
  accused_ids: ids("accused_ids", MAX_ACCUSED).optional(),
  finding_ids: ids("finding_ids", MAX_FINDINGS).optional(),
  event_ids: ids("event_ids", MAX_EVENTS).optional(),                 // in the order the player gives them
  connection_ids: ids("connection_ids", MAX_CONNECTIONS).optional(),  // connections of his own board
}).strict().refine((b) => Object.keys(b).length > 0, "Nothing to save");

export const confrontBody = z.object({
  person_id: numericId("person_id"),
  claim_key: z.string().regex(/^(alibi|(statement|fact):\d{1,18}(:\d{1,2})?)$/, "Unknown claim"),
  finding_id: numericId("finding_id"),
}).strict();

export const submitBody = z.object({
  confirm: z.literal(true, "Confirm that the conclusion can never be changed after this"),
}).strict();

// a line is named, never written: there is no text field
export const voiceBody = z.object({ line_id: z.string().regex(/^[a-z_]+(:[a-z0-9]+){1,4}$/, "Unknown line").max(80) }).strict();

export type SaveDraftInput = z.infer<typeof saveDraftBody>;
export type ConfrontInput = z.infer<typeof confrontBody>;
