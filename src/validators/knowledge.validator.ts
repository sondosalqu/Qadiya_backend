import { z } from "zod";

const id = (label: string) => z.string().regex(/^[0-9]{1,18}$/, `${label} must be a number`).transform((v) => BigInt(v));
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));

export const personParamsSchema = z.object({ personId: id("personId") });

// one fact of a character; knowledge_id = an existing fact of THIS person (checked), null = a new one
const factSchema = z.object({
  knowledge_id: id("knowledge_id").nullish().transform((v) => v ?? null),
  fact_text: z.string().trim().min(1, "A fact needs a text").max(1000),
  disclosure: z.enum(["free", "on_confront", "never"]),
  is_truthful: z.boolean(),
  reveal_clue_id: id("reveal_clue_id").nullish().transform((v) => v ?? null),
}).strict()
  .refine((f) => f.disclosure !== "on_confront" || f.reveal_clue_id !== null,
    { message: "A fact admitted on confrontation needs the clue that makes the character admit it", path: ["reveal_clue_id"] })
  .refine((f) => f.disclosure === "on_confront" || f.reveal_clue_id === null,
    { message: "Only an on_confront fact has a reveal clue", path: ["reveal_clue_id"] });

// PUT /api/admin/persons/:personId/knowledge — the whole sheet: facts not listed are deleted
export const knowledgeBodySchema = z.object({
  personality_prompt: text(4000),
  speaking_style: text(1000),
  facts: z.array(factSchema).max(50),
}).strict();

export type KnowledgeInput = z.infer<typeof knowledgeBodySchema>;
