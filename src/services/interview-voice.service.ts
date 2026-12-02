import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateSpeech } from "./gemini.service.js";

const CACHE_DIR = path.resolve("cache", "tts");

const VOICES = {
  male: ["Charon", "Puck", "Fenrir", "Orus", "Iapetus", "Algenib", "Alnilam", "Rasalgethi", "Schedar", "Umbriel"],
  female: ["Kore", "Aoede", "Leda", "Callirrhoe", "Autonoe", "Despina", "Erinome", "Gacrux", "Sulafat", "Vindemiatrix"],
} as const;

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

export type Gender = keyof typeof VOICES;

function voiceFor(gender: Gender, seed: string) {
  const list = VOICES[gender];
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
}

export async function speak(opts: { text: string; gender: Gender; mood: string; seed: string }) {
  const voice = voiceFor(opts.gender, opts.seed);
  const style = MOOD_STYLE[opts.mood] ?? MOOD_STYLE.calm;
  const key = createHash("sha1").update(`${voice}|${style}|${opts.text}`).digest("hex");
  const file = path.join(CACHE_DIR, `${key}.wav`);

  let wav: Buffer;
  try {
    wav = await readFile(file);
  } catch {
    wav = await generateSpeech({ text: opts.text, voiceName: voice, style });
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, wav).catch(() => undefined);
  }

  return { voice, mime: "audio/wav", audio_base64: wav.toString("base64") };
}
