import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";

/* The spoken lines, the reading of a solution's events, and the voice request.
   The interviews' voice service is the real one; only fetch and the look into the database are replaced. */

vi.mock("../../src/lib/prisma.js", () => ({ prisma: { $queryRaw: async () => [{ voice_name: "Kore" }] } }));
const { env } = await import("../../src/config/env.js");
const { EMOTIONS, claimsOf, claimLine, excerpt, paragraphs, replyTo, verdictLines, accusationLine } = await import("../../src/services/finale/lines.js");
const { cluesOfFinding, peopleOfEvent } = await import("../../src/services/finale/solution.js");
const { speakLine } = await import("../../src/services/finale/voice.js");

const { speak } = await import("../../src/services/interview-voice.service.js");
type Emotion = (typeof EMOTIONS)[number];

describe("claims", () => {
  it("takes the answers of an interview statement, never the questions", () => {
    const claims = claimsOf({ statedAlibi: "at home in Rafidia.", statements: [{ id: "5", text: "Q: Where were you?\nA: At home.\nI slept early.\nQ: Alone?\nA: Yes." }], facts: [{ id: "8", text: "I was driving." }] });
    expect(claims.map((c) => [c.key, c.text])).toEqual([["alibi", "at home in Rafidia."], ["statement:5:1", "At home. I slept early."], ["statement:5:2", "Yes."], ["fact:8", "I was driving."]]);
    expect(claimLine("3", "Sami", claims[0])).toMatchObject({ speaker: "narrator", person_id: null });
    expect(claimLine("3", "Sami", claims[1])).toMatchObject({ speaker: "person", person_id: "3", line_id: "claim:3:statement:5:1" });
  });
  it("cuts long text at a sentence and loses none of a narrative", () => {
    const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} is about the night at 21:${10 + i}.`).join(" ");
    expect(excerpt(long)).toMatch(/\.$/);
    expect(excerpt(long).length).toBeLessThanOrEqual(320);
    expect(paragraphs(long).join(" ")).toBe(long);
  });
});

describe("nothing before the submit tells who is guilty", () => {
  it("the reply depends only on the person and on how many exhibits he was shown", () => {
    expect(replyTo("4", 2)).toEqual(replyTo("4", 2));
    for (const p of ["1", "2", "3"]) expect([1, 2, 3, 4, 5, 9].map((n) => replyTo(p, n).emotion)).toEqual(["defensive", "nervous", "angry", "shaken", "sad", "sad"]);
    expect(accusationLine("1").emotion).toBe(accusationLine("2").emotion);
  });
  it("a confession is staged only when the case file has the words", () => {
    const base = { outcome: "success" as const, reasons: [], innocent: [], missed: [] };
    const has = verdictLines({ ...base, correct: [{ id: "1", name: "Rami", confession: ["I struck him."] }] });
    const no = verdictLines({ ...base, correct: [{ id: "1", name: "Rami", confession: [] }] });
    expect(has.map((l) => l.line_id)).toEqual(["culprit:1", "confession:1:1", "outcome:1"]);
    expect(has[1].text).toBe("I struck him.");
    expect(no.map((l) => l.line_id)).toEqual(["culprit:1", "outcome:1"]);
  });
});

describe("reading the solution", () => {
  const people = [{ id: "1", name: "Dr. Rami Haddad" }, { id: "2", name: "Laila Haddad" }, { id: "4", name: "Omar Khatib" }];
  it("names the people of an event only when its title says who acts", () => {
    expect(peopleOfEvent("Omar Khatib strikes Rami Haddad with the statuette", people)).toEqual(["1", "4"]);
    expect(peopleOfEvent("Khatib leaves the alley", people)).toEqual(["4"]);
    expect(peopleOfEvent("Haddad leaves the alley", people)).toEqual([]);      // two people have that name
    expect(peopleOfEvent("Omar Khatib's van enters the parking", people)).toEqual([]);
    expect(peopleOfEvent("Rami Haddad is struck with the statuette", people)).toEqual([]);
    expect(peopleOfEvent("The technician finds Rami Haddad", people)).toEqual([]);
  });
  it("a finding stands for its own clue and for a whole file, not for a region the player never found", () => {
    const facts = { evidenceOf: new Map([["10", ["1"]], ["11", ["1", "2"]], ["12", ["3"]]]), regionOn: new Set(["10|1"]) };
    expect(cluesOfFinding({ clueId: null, exhibits: ["1"] }, facts)).toEqual(["11"]);
    expect(cluesOfFinding({ clueId: "10", exhibits: ["1"] }, facts)).toEqual(["10", "11"]);
    expect(cluesOfFinding({ clueId: null, exhibits: [] }, facts)).toEqual([]);
  });
});

describe("the voice of the finale is the voice of the interviews", () => {
  const pcm = randomBytes(40);
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const ok = () => answer({ candidates: [{ content: { parts: [{ inlineData: { data: pcm.toString("base64"), mimeType: "audio/L16;rate=24000" } }] } }] });
  const line = (text: string, person: string | null = "7", emotion: Emotion = "nervous") => ({ line_id: "x:1", scene: "confrontation" as const, speaker: person ? "person" as const : "narrator" as const, person_id: person, text, emotion });
  const unique = (text: string) => `${text} ${randomBytes(6).toString("hex")}`;            // never a line that is in the cache already
  const before = env.GEMINI_API_KEY;
  const spy = vi.spyOn(globalThis, "fetch");
  const sent = (i: number) => { const [url, init] = spy.mock.calls[i] as [string, RequestInit]; const b = JSON.parse(String(init.body)); const part = b.contents[0].parts[0]; return { url, text: part.text as string, style: part.speech_metadata?.style as string, voice: b.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName as string }; };
  const made: string[] = [];
  const sounds = () => { try { return readdirSync("cache/tts").map((f) => path.resolve("cache/tts", f)); } catch { return []; } };
  const old = new Set(sounds());
  /** the sound files made since the last call (removed at the end) */
  const remember = () => { const fresh = sounds().filter((f) => !old.has(f)); fresh.forEach((f) => old.add(f)); made.push(...fresh); return fresh; };

  beforeEach(() => { spy.mockReset(); env.GEMINI_API_KEY = "test-key"; });
  afterAll(() => { spy.mockRestore(); env.GEMINI_API_KEY = before; for (const f of made) rmSync(f, { force: true }); });

  it("a line in the finale and the same line in an interview are one sound: same model, voice, style and file", async () => {
    spy.mockImplementation(async () => ok());
    const text = unique("I don't know.");
    const [a, b] = await Promise.all([speakLine(line(text)), speakLine(line(text))]);
    expect(spy).toHaveBeenCalledTimes(1);                                     // asked twice at once, paid once
    expect(sent(0).url).toContain(`/${encodeURIComponent(env.GEMINI_TTS_MODEL)}:generateContent`);
    expect(sent(0).voice).toBe("Kore");
    expect(sent(0).text).toBe(text);                                          // the model reads the text word for word: no instructions in it
    expect(sent(0).style).toMatch(/^nervously/);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ line_id: "x:1", text, emotion: "nervous", voice: "Kore", mime: "audio/wav" });
    expect(remember()).toHaveLength(1);
    const interview = await speak({ text, voice: "Kore", mood: "nervous" });
    expect(spy).toHaveBeenCalledTimes(1);                                     // the interview finds it in the cache
    expect(interview.audio_base64).toBe(a.audio_base64);
  });

  it("every feeling of the finale has a mood the interview voice knows", async () => {
    spy.mockImplementation(async () => ok());
    const styles: string[] = [];
    for (const e of EMOTIONS) { const text = unique(e); await speakLine(line(text, "7", e)); const i = spy.mock.calls.length - 1; remember(); styles.push(sent(i).style); }
    const calm = styles[EMOTIONS.indexOf("neutral")];
    expect(styles.every(Boolean)).toBe(true);
    expect(EMOTIONS.filter((e, i) => e !== "neutral" && styles[i] === calm)).toEqual([]);
  });

  it("the narrator has his own voice, and every failure has a clear code", async () => {
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);
    spy.mockImplementation(async () => answer({}));
    expect(await code(speakLine(line(unique("Silence."), null)))).toBe("AI_BAD_RESPONSE");
    expect(sent(0).voice).toBe("Charon");
    spy.mockImplementation(async () => answer({}, 429));
    expect(await code(speakLine(line(unique("Two."))))).toBe("AI_RATE_LIMITED");
    spy.mockRejectedValue(new Error("timeout"));
    expect(await code(speakLine(line(unique("Three."))))).toBe("AI_UNAVAILABLE");
    env.GEMINI_API_KEY = undefined as never;
    expect(await code(speakLine(line(unique("Four."))))).toBe("AI_NOT_CONFIGURED");
  });
});
