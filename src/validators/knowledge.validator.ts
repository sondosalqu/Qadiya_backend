import { z } from "zod";
import { BASES } from "../characters/library.js";
import { appearanceSchema as importedAppearance } from "../importer/schema.js";
import { GEMINI_VOICES } from "../services/interview-voice.service.js";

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

// v4.11: the interview voice is one of Mayar's Gemini voices, by its exact name (never guessed from the name or role)
export const VOICE_NAMES = GEMINI_VOICES.map((v) => v.name);
const voiceSchema = z.string().refine((v) => VOICE_NAMES.includes(v), { message: "Pick one of the interview voices (GET /api/interviews/voices)" });

// the 3D look: one definition for the importer, this page and the game; a model must be one of the library's
export const appearanceSchema = importedAppearance.extend({
  base_id: importedAppearance.shape.base_id.refine((v) => v === undefined || BASES.some((b) => b.id === v), { message: "Pick a character of the library" }),
});
export type Appearance = z.infer<typeof appearanceSchema>;

// PUT /api/admin/persons/:personId/knowledge — a field left out stays as it is:
//   facts            when sent, the whole list: facts not listed are deleted
//   voice_name       a voice name, or null = the default voice
//   appearance       the whole look (replaces the old one), or null / {} = no look (neutral figure)
// so the voice or the look alone can be saved without touching the facts or the personality.
// One request saves one part, because If-Match has the version of one part: the sheet (personality, speaking style,
// facts) or the look (voice, appearance).
export const isLook = (b: { voice_name?: unknown; appearance?: unknown }) => b.voice_name !== undefined || b.appearance !== undefined;
export const knowledgeBodySchema = z.object({
  personality_prompt: text(4000).optional(),
  speaking_style: text(1000).optional(),
  facts: z.array(factSchema).max(50).optional(),
  voice_name: voiceSchema.nullable().optional(),
  appearance: appearanceSchema.nullable().optional()
    .transform((a) => (a === undefined ? undefined : a === null || Object.keys(a).length === 0 ? null : a)),
}).strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: "Nothing to save" })
  .refine((b) => !(isLook(b) && (b.personality_prompt !== undefined || b.speaking_style !== undefined || b.facts !== undefined)),
    { message: "Save the character sheet and the voice/look in two requests: each has its own version" });

export type KnowledgeInput = z.infer<typeof knowledgeBodySchema>;
