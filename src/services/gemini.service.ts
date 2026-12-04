import { env } from "../config/env.js";
import { HttpError } from "../utils/HttpError.js";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const TIMEOUT_MS = 25_000;

export type ChatTurn = { role: "user" | "model"; text: string };

export type JsonSchema = {
  type: "OBJECT" | "ARRAY" | "STRING" | "INTEGER" | "NUMBER" | "BOOLEAN";
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  description?: string;
  enum?: string[];
};

export function geminiEnabled(): boolean {
  return Boolean(env.GEMINI_API_KEY);
}

type GeminiResponse = {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string; status?: string };
};

export async function generateJson<T>(opts: {
  system: string;
  turns: ChatTurn[];
  schema: JsonSchema;
  temperature?: number;
  maxOutputTokens?: number;
}): Promise<T> {
  if (!env.GEMINI_API_KEY) {
    throw new HttpError(503, "Interviews are not set up on the server yet", "AI_NOT_CONFIGURED");
  }

  const legacy = env.GEMINI_MODEL.startsWith("gemini-2.");
  const body = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: opts.turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    generationConfig: {
      temperature: opts.temperature ?? 0.7,
      maxOutputTokens: opts.maxOutputTokens ?? (legacy ? 600 : 2048),
      responseMimeType: "application/json",
      responseSchema: opts.schema,
      ...(legacy ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  };

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timeout = (err as Error)?.name === "TimeoutError";
    throw new HttpError(
      504,
      timeout ? "The witness is taking too long to answer. Try again." : "Could not reach the AI service",
      "AI_UNAVAILABLE",
    );
  }

  const data = (await res.json().catch(() => ({}))) as GeminiResponse;

  if (!res.ok) {
    if (res.status === 429) {
      throw new HttpError(429, "Too many questions right now. Wait a minute and try again.", "AI_RATE_LIMITED");
    }
    console.error("[gemini] error", res.status, data.error?.status, data.error?.message);
    throw new HttpError(502, "The AI service returned an error", "AI_ERROR");
  }

  if (data.promptFeedback?.blockReason) {
    throw new HttpError(422, "That question can't be answered. Try asking differently.", "AI_BLOCKED");
  }

  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  try {
    return JSON.parse(text) as T;
  } catch {
    console.error("[gemini] not JSON", data.candidates?.[0]?.finishReason, text.slice(0, 200));
    throw new HttpError(502, "The AI service returned an unreadable answer", "AI_BAD_RESPONSE");
  }
}

const TTS_SAMPLE_RATE = 24_000;

type GeminiAudioResponse = {
  candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] } }[];
  error?: { message?: string; status?: string };
};

function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function generateSpeech(opts: { text: string; voiceName: string; style?: string }): Promise<Buffer> {
  if (!env.GEMINI_API_KEY) {
    throw new HttpError(503, "Voice is not set up on the server yet", "AI_NOT_CONFIGURED");
  }

  const prompt = opts.style ? `${opts.style}: ${opts.text}` : opts.text;
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voiceName } } },
    },
  };

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/${encodeURIComponent(env.GEMINI_TTS_MODEL)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(504, "Voice took too long", "AI_UNAVAILABLE");
  }

  const data = (await res.json().catch(() => ({}))) as GeminiAudioResponse;
  if (!res.ok) {
    if (res.status === 429) throw new HttpError(429, "Voice limit reached for now", "AI_RATE_LIMITED");
    console.error("[gemini-tts] error", res.status, data.error?.status, data.error?.message);
    throw new HttpError(502, "The voice service returned an error", "AI_ERROR");
  }

  const audio = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
  if (!audio?.data) throw new HttpError(502, "The voice service returned no audio", "AI_BAD_RESPONSE");

  const rate = Number(/rate=(\d+)/.exec(audio.mimeType ?? "")?.[1]) || TTS_SAMPLE_RATE;
  return pcmToWav(Buffer.from(audio.data, "base64"), rate);
}
