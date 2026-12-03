import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../lib/prisma.js";
import { env } from "../config/env.js";
import { generateSpeech } from "./gemini.service.js";

const CACHE_DIR = path.resolve("cache", "tts");

export type VoiceGender = "male" | "female";

export const GEMINI_VOICES: { name: string; gender: VoiceGender; style: string }[] = [
  { name: "Zephyr", gender: "female", style: "Bright" },
  { name: "Kore", gender: "female", style: "Firm" },
  { name: "Leda", gender: "female", style: "Youthful" },
  { name: "Aoede", gender: "female", style: "Breezy" },
  { name: "Callirrhoe", gender: "female", style: "Easy-going" },
  { name: "Autonoe", gender: "female", style: "Bright" },
  { name: "Despina", gender: "female", style: "Smooth" },
  { name: "Erinome", gender: "female", style: "Clear" },
  { name: "Laomedeia", gender: "female", style: "Upbeat" },
  { name: "Achernar", gender: "female", style: "Soft" },
  { name: "Gacrux", gender: "female", style: "Mature" },
  { name: "Pulcherrima", gender: "female", style: "Forward" },
  { name: "Vindemiatrix", gender: "female", style: "Gentle" },
  { name: "Sulafat", gender: "female", style: "Warm" },
  { name: "Puck", gender: "male", style: "Upbeat" },
  { name: "Charon", gender: "male", style: "Informative" },
  { name: "Fenrir", gender: "male", style: "Excitable" },
  { name: "Orus", gender: "male", style: "Firm" },
  { name: "Enceladus", gender: "male", style: "Breathy" },
  { name: "Iapetus", gender: "male", style: "Clear" },
  { name: "Umbriel", gender: "male", style: "Easy-going" },
  { name: "Algieba", gender: "male", style: "Smooth" },
  { name: "Algenib", gender: "male", style: "Gravelly" },
  { name: "Rasalgethi", gender: "male", style: "Informative" },
  { name: "Alnilam", gender: "male", style: "Firm" },
  { name: "Schedar", gender: "male", style: "Even" },
  { name: "Achird", gender: "male", style: "Friendly" },
  { name: "Zubenelgenubi", gender: "male", style: "Casual" },
  { name: "Sadachbia", gender: "male", style: "Lively" },
  { name: "Sadaltager", gender: "male", style: "Knowledgeable" },
];

const MOOD_STYLE: Record<string, string> = {
  calm: "Say this like a real person in a police interview, relaxed and conversational, with natural small pauses",
  nervous:
    "Say this nervously, like a scared person in a police interview: shaky voice, stuttering a little on some words, hesitating, quick breaths and short pauses",
  angry: "Say this angrily, raising your voice a little, like someone offended in a police interview",
  defensive: "Say this defensively and a bit annoyed, like someone who feels accused",
  sad: "Say this sadly and quietly, with a tired voice and slow pauses",
  confessing:
    "Say this slowly and quietly, with a trembling voice and long pauses, like someone who finally gives up and admits the truth",
};

function findVoice(name: string | null | undefined) {
  if (!name) return null;
  return GEMINI_VOICES.find((v) => v.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
}

export async function voiceForPerson(personId: bigint) {
  const rows = await prisma.$queryRaw<{ voice_name: string | null }[]>`
    SELECT to_jsonb(p) ->> 'voice_name' AS voice_name FROM persons p WHERE person_id = ${personId}`;
  const chosen = findVoice(rows[0]?.voice_name) ?? findVoice(env.GEMINI_TTS_DEFAULT_VOICE) ?? GEMINI_VOICES[0];
  return { voice: chosen.name, gender: chosen.gender };
}

export async function speak(opts: { text: string; voice: string; mood: string }) {
  const style = MOOD_STYLE[opts.mood] ?? MOOD_STYLE.calm;
  const key = createHash("sha1").update(`${opts.voice}|${style}|${opts.text}`).digest("hex");
  const file = path.join(CACHE_DIR, `${key}.wav`);

  let wav: Buffer;
  try {
    wav = await readFile(file);
  } catch {
    wav = await generateSpeech({ text: opts.text, voiceName: opts.voice, style });
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, wav).catch(() => undefined);
  }

  return { voice: opts.voice, mime: "audio/wav", audio_base64: wav.toString("base64") };
}
