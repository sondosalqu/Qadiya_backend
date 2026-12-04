import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { env } from "../config/env.js";
import { HttpError } from "../utils/HttpError.js";
import { withDraftCase } from "./draft-guard.service.js";
import { checkReachability } from "./reachability.service.js";
import { appearanceSchema, VOICE_NAMES, type Appearance, type KnowledgeInput } from "../validators/knowledge.validator.js";

/* =====================================================================
   Character Knowledge (admin only): who a character is (personality, way of speaking) and what
   they know, for the interviews.

     free         says it when asked
     on_confront  admits it only when confronted with a finding of reveal_clue
     never        knows it, never admits it
     is_truthful  false = a lie the character keeps telling

   The interview code (Mayar's interrogation.service) reads exactly these columns:
   persons.personality_prompt / speaking_style and character_knowledge.fact_text / disclosure /
   is_truthful / reveal_clue_id, and since v4.11 persons.voice_name / appearance (the voice and the
   Character3D look). This file writes them and nothing else, so that contract stays.

   Admin routes only (requireRole("admin")); no player route reads character_knowledge or the
   personality. Changes run in withDraftCase (case row locked, a draft only; v4.9 refuses the rest).
   ===================================================================== */


const factSelect = { knowledge_id: true, fact_text: true, disclosure: true, is_truthful: true, reveal_clue_id: true } as const;
type FactRow = { knowledge_id: bigint; fact_text: string; disclosure: string; is_truthful: boolean; reveal_clue_id: bigint | null };

/** the stored look as the admin page sees it: only the keys of Mayar's CharacterAppearance (anything else is dropped) */
function appearanceDto(v: unknown): Appearance | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const parsed = appearanceSchema.safeParse(Object.fromEntries(Object.entries(v).filter(([k]) => k in appearanceSchema.shape)));
  return parsed.success && Object.keys(parsed.data).length ? parsed.data : null;
}
/** the stored voice: one of the interview voices, else null (the interview then uses the default voice) */
const voiceDto = (v: string | null) => (v !== null && VOICE_NAMES.includes(v) ? v : null);

function factDto(f: FactRow, clues: Map<string, { code: string; title: string }>) {
  const clue = f.reveal_clue_id === null ? null : clues.get(String(f.reveal_clue_id));
  return {
    knowledge_id: String(f.knowledge_id),
    fact_text: f.fact_text,
    disclosure: f.disclosure as "free" | "on_confront" | "never",
    is_truthful: f.is_truthful,
    reveal_clue: f.reveal_clue_id === null ? null : { clue_id: String(f.reveal_clue_id), code: clue?.code ?? "?", title: clue?.title ?? "" },
  };
}

/** a warning (not a refusal): facts for someone the player can never interview are never used */
function personWarnings(p: { full_name: string; is_interrogable: boolean }, facts: number) {
  return !p.is_interrogable && facts > 0
    ? [{ code: "KNOWLEDGE_ON_NON_INTERROGABLE", message: `${p.full_name} cannot be interviewed, so these facts are never used in an interview` }]
    : [];
}

// ---------- read ----------
export async function getKnowledge(caseId: bigint) {
  const c = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { case_id: true, case_number: true, title: true, publish_status: true, victim_person_id: true } });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  const [persons, clues, reach] = await Promise.all([
    prisma.persons.findMany({
      where: { case_id: caseId },
      orderBy: [{ display_order: "asc" }, { person_id: "asc" }],
      select: {
        person_id: true, code: true, full_name: true, person_role: true, status_label: true, is_hidden_initially: true, is_interrogable: true,
        personality_prompt: true, speaking_style: true, voice_name: true, appearance: true,
        character_knowledge: { orderBy: { knowledge_id: "asc" }, select: factSelect },
      },
    }),
    prisma.clues.findMany({ where: { case_id: caseId }, orderBy: { code: "asc" }, select: { clue_id: true, code: true, title: true } }),
    checkReachability(prisma, caseId),
  ]);
  const clueMap = new Map(clues.map((x) => [String(x.clue_id), { code: x.code, title: x.title }]));
  const findable = new Set(reach.findableNow);
  return {
    case: { case_id: String(c.case_id), case_number: c.case_number, title: c.title, publish_status: c.publish_status, editable: c.publish_status === "draft" },
    default_voice: env.GEMINI_TTS_DEFAULT_VOICE,                     // what a person with voice_name null speaks with
    persons: persons.map((p) => ({
      person_id: String(p.person_id), code: p.code, full_name: p.full_name, role: p.person_role, status_label: p.status_label,
      hidden: p.is_hidden_initially, interrogable: p.is_interrogable, is_victim: c.victim_person_id === p.person_id,
      personality_prompt: p.personality_prompt, speaking_style: p.speaking_style,
      voice_name: voiceDto(p.voice_name), appearance: appearanceDto(p.appearance),
      facts: p.character_knowledge.map((f) => factDto(f, clueMap)),
      warnings: personWarnings(p, p.character_knowledge.length),
    })),
    // for on_confront: a confront presents a finding, so a clue nobody can make a finding with never reveals the fact
    clues: clues.map((x) => ({ clue_id: String(x.clue_id), code: x.code, title: x.title, findable: findable.has(String(x.clue_id)) })),
  };
}

// ---------- write: the character sheet of one person (a field left out stays as it is) ----------
export async function saveKnowledge(personId: bigint, input: KnowledgeInput) {
  const owner = await prisma.persons.findUnique({ where: { person_id: personId }, select: { case_id: true } });
  if (!owner) throw new HttpError(404, "Person not found", "PERSON_NOT_FOUND");
  const caseId = owner.case_id;

  return withDraftCase(caseId, async (tx) => {
    const person = await tx.persons.findUniqueOrThrow({
      where: { person_id: personId },
      select: { person_id: true, case_id: true, full_name: true, is_interrogable: true, character_knowledge: { select: { knowledge_id: true } } },
    });
    if (person.case_id !== caseId) throw new HttpError(409, "The person moved to another case", "PERSON_MOVED");   // cannot happen (v4.9), checked anyway

    // every knowledge_id sent must be one of THIS person's facts, each once
    const facts = input.facts;                                        // undefined = the facts stay as they are
    const own = new Set(person.character_knowledge.map((k) => String(k.knowledge_id)));
    const sent = (facts ?? []).filter((f) => f.knowledge_id !== null).map((f) => String(f.knowledge_id));
    if (new Set(sent).size !== sent.length) throw new HttpError(422, "A fact is listed twice", "FACT_TWICE");
    const foreign = sent.filter((id) => !own.has(id));
    if (foreign.length) throw new HttpError(422, "A fact is not one of this person's", "KNOWLEDGE_NOT_OF_PERSON", { knowledge_ids: foreign });

    // every reveal clue must be a clue of the same case
    const clueIds = [...new Set((facts ?? []).flatMap((f) => (f.reveal_clue_id === null ? [] : [f.reveal_clue_id])))];
    if (clueIds.length) {
      const found = await tx.clues.count({ where: { case_id: caseId, clue_id: { in: clueIds } } });
      if (found !== clueIds.length) throw new HttpError(422, "A reveal clue is not a clue of this case", "CLUE_NOT_IN_CASE");
    }

    const data: Prisma.personsUpdateInput = {};
    if (input.personality_prompt !== undefined) data.personality_prompt = input.personality_prompt;
    if (input.speaking_style !== undefined) data.speaking_style = input.speaking_style;
    if (input.voice_name !== undefined) data.voice_name = input.voice_name;
    if (input.appearance !== undefined) data.appearance = input.appearance === null ? Prisma.DbNull : input.appearance;
    if (Object.keys(data).length) await tx.persons.update({ where: { person_id: personId }, data });
    if (facts) {
      const keep = new Set(sent);
      const gone = [...own].filter((id) => !keep.has(id)).map((id) => BigInt(id));
      if (gone.length) await tx.character_knowledge.deleteMany({ where: { person_id: personId, knowledge_id: { in: gone } } });
      for (const f of facts) {
        const row = { fact_text: f.fact_text, disclosure: f.disclosure, is_truthful: f.is_truthful, reveal_clue_id: f.reveal_clue_id };
        if (f.knowledge_id !== null) await tx.character_knowledge.update({ where: { knowledge_id: f.knowledge_id }, data: row });
        else await tx.character_knowledge.create({ data: { person_id: personId, ...row } });
      }
    }

    const [saved, clues, now] = await Promise.all([
      tx.character_knowledge.findMany({ where: { person_id: personId }, orderBy: { knowledge_id: "asc" }, select: factSelect }),
      tx.clues.findMany({ where: { case_id: caseId }, select: { clue_id: true, code: true, title: true } }),
      tx.persons.findUniqueOrThrow({ where: { person_id: personId }, select: { personality_prompt: true, speaking_style: true, voice_name: true, appearance: true } }),
    ]);
    const clueMap = new Map(clues.map((x) => [String(x.clue_id), { code: x.code, title: x.title }]));
    return {
      person_id: String(personId),
      personality_prompt: now.personality_prompt,
      speaking_style: now.speaking_style,
      voice_name: voiceDto(now.voice_name),
      appearance: appearanceDto(now.appearance),
      facts: saved.map((f) => factDto(f, clueMap)),
      warnings: personWarnings(person, saved.length),
    };
  }, "Character knowledge");
}

