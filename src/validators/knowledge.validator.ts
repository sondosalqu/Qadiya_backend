import { z } from "zod";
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

// v4.11: the 3D look, exactly the keys of Mayar's CharacterAppearance (Character3D); every key optional,
// a missing key = the neutral default. Never guessed from the name (no hijab, beard or voice by name).
const HEX = /^#[0-9a-fA-F]{6}$/;
const color = z.string().regex(HEX, "A colour is #RRGGBB").transform((v) => v.toUpperCase());
export const appearanceSchema = z.object({
  skin_tone: color.optional(),
  hair_style: z.enum(["short", "long", "bald"]).optional(),
  hair_color: color.optional(),
  facial_hair: z.enum(["none", "beard", "mustache"]).optional(),
  headwear: z.enum(["none", "hijab"]).optional(),
  headwear_color: color.optional(),
  glasses: z.boolean().optional(),
  shirt_color: color.optional(),
}).strict();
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
