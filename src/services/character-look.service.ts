import { prisma } from "../lib/prisma.js";
import { BASES, chooseCast, dressed, type CastPerson } from "../characters/library.js";
import { appearanceSchema, type Appearance } from "../validators/knowledge.validator.js";
import { env } from "../config/env.js";
import { GEMINI_VOICES } from "./interview-voice.service.js";
import type { Tx } from "./draft-guard.service.js";

/* =====================================================================
   How every person of a case looks: ONE answer for the people page, the interviews, the confrontations and the
   final hall. It is what is saved (persons.appearance) with the model of the character library filled in:

     base_id  saved with the case → that model, always (chosen by an admin, or by lockLooks at publish)
              not saved           → chosen here for the whole case together, the same every time
     sex      of the chosen character, or saved, or what the look says (a beard, a hijab), or the voice an admin chose for the person, or a word of the case file that says it
              ("wife", "his brother"), else the voice the person speaks with. Never the name.

   Reading never writes: a case published before the library keeps its rows as they are.
   ===================================================================== */

export type ResolvedLook = Appearance & { base_id: string; sex: "male" | "female" };
export interface LookOf { look: ResolvedLook; /** what is saved, or null */ saved: Appearance | null; /** false = nothing in the case says it */ sexKnown: boolean }

/** what is saved, without the keys or values the game does not know */
export function savedLook(v: unknown): Appearance | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const known = Object.entries(v).flatMap(([k, value]) => {
    const field = Object.hasOwn(appearanceSchema.shape, k) ? appearanceSchema.shape[k as keyof Appearance] : null;
    const r = field?.safeParse(value);
    return r?.success && r.data !== undefined ? [[k, r.data] as const] : [];
  });
  return known.length ? (Object.fromEntries(known) as Appearance) : null;
}

const WOMAN = "wife|widow|mother|sister|daughter|aunt|niece|grandmother|granddaughter|girlfriend|fianc[eé]e|housewife|waitress|ex-wife|stepmother|stepsister|stepdaughter|half-sister";
const MAN = "husband|widower|father|brother|son|uncle|nephew|grandfather|grandson|boyfriend|fianc[eé]|waiter|ex-husband|stepfather|stepbrother|stepson|half-brother";
/** "Wife", "the victim's elder brother", "Brother of the victim": the first word that says it, and only when it is this person's own word */
export function sexOfWords(text: string | null): "male" | "female" | null {
  const own = (text ?? "").toLowerCase().split(/\bof\b|,|;|\(/)[0].replace(/\b[\p{L}-]+['’]s\b/gu, " ").trim();      // "friend of his sister", "his wife's lawyer"
  const last = own.split(/\s+/).at(-1) ?? "";
  if (new RegExp(`^(?:${WOMAN})$`, "u").test(last)) return "female";
  return new RegExp(`^(?:${MAN})$`, "u").test(last) ? "male" : null;
}

export interface LookSource { /** the code of the file (P-01), so a case is cast the same before and after it is saved */ key: string; age: number | null; voice_name: string | null; relation_to_victim: string | null; saved: Appearance | null }

/** Everybody of one case, in the order of `people`. */
const sexOfLook = (l: Appearance | null) => (l?.facial_hair === "beard" || l?.facial_hair === "mustache" ? "male" as const : l?.headwear === "hijab" ? "female" as const : undefined);

export function resolveLooks(people: LookSource[]): LookOf[] {
  const voice = (name: string | null) => GEMINI_VOICES.find((v) => v.name.toLowerCase() === name?.trim().toLowerCase())?.gender;
  const known = people.map((p) => BASES.find((b) => b.id === p.saved?.base_id)?.sex ?? p.saved?.sex ?? sexOfLook(p.saved) ?? voice(p.voice_name) ?? sexOfWords(p.relation_to_victim));
  const sex = known.map((s) => s ?? voice(env.GEMINI_TTS_DEFAULT_VOICE) ?? "male");          // the default voice is what they speak with
  const cast = chooseCast(people.map((p, i): CastPerson => ({ id: p.key, age: p.age, look: { ...p.saved, sex: sex[i] } })));
  return people.map((p, i) => {
    const base = cast.get(p.key)!;
    return { look: { ...p.saved, ...dressed(p.saved ?? {}, base), sex: sex[i], base_id: base.id }, saved: p.saved, sexKnown: !!known[i] };
  });
}

export async function looksOf(db: Tx | typeof prisma, caseId: bigint): Promise<Map<string, LookOf>> {
  const rows = await db.persons.findMany({
    where: { case_id: caseId }, orderBy: { person_id: "asc" },
    select: { person_id: true, code: true, age: true, voice_name: true, relation_to_victim: true, appearance: true },
  });
  const looks = resolveLooks(rows.map((p) => ({ ...p, key: p.code ?? p.person_id.toString(), saved: savedLook(p.appearance) })));
  return new Map(rows.map((p, i) => [p.person_id.toString(), looks[i]]));
}

/** At publish: the model everybody has now is written down, so a face stays the same whatever joins the library later. */
export async function lockLooks(tx: Tx, caseId: bigint): Promise<void> {
  for (const [id, { look, saved }] of await looksOf(tx, caseId))
    if (saved?.base_id !== look.base_id || saved?.sex !== look.sex)
      await tx.persons.update({ where: { person_id: BigInt(id) }, data: { appearance: { ...saved, sex: look.sex, base_id: look.base_id } } });
}
