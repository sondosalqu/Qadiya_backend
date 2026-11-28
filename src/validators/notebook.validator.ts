import { z } from "zod";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

export const NOTE_CATEGORIES = ["observation", "hypothesis", "question", "follow_up"] as const;
export const ATTACHMENT_KINDS = ["evidence", "person", "statement", "timeline_event"] as const;
export const MAX_ATTACHMENTS_PER_NOTE = 20;

export const caseParams = z.object({ caseId: numericId("caseId") });
export const noteParams = z.object({ caseId: numericId("caseId"), noteId: numericId("noteId") });
export const attachmentParams = z.object({ caseId: numericId("caseId"), noteId: numericId("noteId"), attachmentId: numericId("attachmentId") });

export const attachmentBody = z.object({
  kind: z.enum(ATTACHMENT_KINDS),
  ref_id: z.string().regex(/^\d{1,18}$/, "ref_id must be a number").transform((v) => BigInt(v)),
}).strict();

const title = z.string().trim().min(1, "A note needs a title").max(200);
const body = z.string().max(20_000).nullable();
const attachments = z.array(attachmentBody).max(MAX_ATTACHMENTS_PER_NOTE);

// progress_id is never accepted from the request: .strict() refuses any field not listed here
export const createNoteBody = z.object({
  category: z.enum(NOTE_CATEGORIES),
  title,
  body: body.optional(),
  is_pinned: z.boolean().optional(),
  attachments: attachments.optional(),
}).strict();

export const updateNoteBody = z.object({
  category: z.enum(NOTE_CATEGORIES).optional(),
  title: title.optional(),
  body: body.optional(),
  is_pinned: z.boolean().optional(),
  attachments: attachments.optional(),            // the whole set: replaces the note's attachments
}).strict().refine((b) => Object.keys(b).length > 0, "Nothing to update");

export const pinBody = z.object({ pinned: z.boolean() }).strict();

export type AttachmentInput = z.infer<typeof attachmentBody>;
export type CreateNoteInput = z.infer<typeof createNoteBody>;
export type UpdateNoteInput = z.infer<typeof updateNoteBody>;
