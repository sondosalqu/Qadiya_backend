import { env } from "../../config/env.js";
import { GEMINI_VOICES, speak, voiceForPerson } from "../interview-voice.service.js";
import type { Emotion, Line } from "./lines.js";

/* =====================================================================
   The voice of the finale is the voice of the interviews: same service, same model, same voices, same cache.
   This file only translates. It speaks a Line that conclusion.service already allowed this player to hear;
   it never receives text from a request.
   ===================================================================== */

/** The feelings of the finale in the moods the interview voice knows. The body and the face still show the finer difference. */
const MOOD: Record<Emotion, "calm" | "nervous" | "angry" | "defensive" | "sad" | "confessing"> = {
  neutral: "calm",
  defensive: "defensive",
  nervous: "nervous",
  angry: "angry",
  shaken: "nervous",
  sad: "sad",
  crying: "confessing",
  breakdown: "confessing",
};

function narratorVoice() {
  const wanted = env.GEMINI_NARRATOR_VOICE.trim().toLowerCase();
  return GEMINI_VOICES.find((v) => v.name.toLowerCase() === wanted)?.name ?? "Charon";
}

type Spoken = Awaited<ReturnType<typeof speak>>;
// two players (or a double click) asking for the same new line pay for it once
const running = new Map<string, Promise<Spoken>>();

function once(text: string, voice: string, mood: string): Promise<Spoken> {
  const key = JSON.stringify([voice, mood, text]);
  let job = running.get(key);
  if (!job) {
    job = speak({ text, voice, mood }).finally(() => running.delete(key));
    running.set(key, job);
  }
  return job;
}

export async function speakLine(line: Line) {
  const voice = line.person_id === null ? narratorVoice() : (await voiceForPerson(BigInt(line.person_id))).voice;
  const sound = await once(line.text, voice, line.person_id === null ? "calm" : MOOD[line.emotion]);
  // the text goes with the sound, so the subtitle is always the sentence that is spoken
  return { line_id: line.line_id, text: line.text, emotion: line.emotion, ...sound };
}
