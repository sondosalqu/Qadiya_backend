import { z } from "zod";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

export const NODE_KINDS = ["person", "evidence", "statement", "report", "observation", "timeline_event"] as const;
export const RELATION_TYPES = ["found_at", "mentions", "contradicts", "possible_motive", "seen_with", "owns", "related_to", "custom"] as const;

export const caseParams = z.object({ caseId: numericId("caseId") });
export const nodeParams = z.object({ caseId: numericId("caseId"), nodeId: numericId("nodeId") });
export const connectionParams = z.object({ caseId: numericId("caseId"), connectionId: numericId("connectionId") });

// pos_x / pos_y are NUMERIC(10,2): keep the board in a sane area
const coord = z.number().finite().min(-100_000).max(100_000);

// progress_id is never accepted from the request: .strict() refuses any field not listed here
export const addNodeBody = z.union([
  z.object({
    kind: z.enum(NODE_KINDS),
    ref_id: z.string().regex(/^\d{1,18}$/, "ref_id must be a number").transform((v) => BigInt(v)),
    x: coord.optional(),
    y: coord.optional(),
  }).strict(),
  // a sticky note: the player's own words, not a case record
  z.object({
    kind: z.literal("note"),
    label: z.string().trim().min(1, "A sticky note needs a text").max(200),
    x: coord.optional(),
    y: coord.optional(),
  }).strict(),
]);

export const moveNodeBody = z.object({ x: coord, y: coord }).strict();

export const addConnectionBody = z.object({
  from_node_id: z.string().regex(/^\d{1,18}$/).transform((v) => BigInt(v)),
  to_node_id: z.string().regex(/^\d{1,18}$/).transform((v) => BigInt(v)),
  relation_type: z.enum(RELATION_TYPES),
  custom_label: z.string().trim().min(1).max(100).nullable().optional(),
}).strict()
  .refine((b) => b.from_node_id !== b.to_node_id, "Connect two different nodes")
  .refine((b) => b.relation_type !== "custom" || !!b.custom_label, "A custom relation needs a label");

export type AddNodeInput = z.infer<typeof addNodeBody>;
export type AddConnectionInput = z.infer<typeof addConnectionBody>;
