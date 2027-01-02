import { createHash } from "node:crypto";
import { DEFAULT_TZ } from "../../importer/util/dates.js";
import type { PartialReason, Outcome } from "./scoring.js";

/* =====================================================================
   Every sentence spoken in the finale. Fixed templates filled with the case's own records and the
   player's own choices; no AI writes any of it. The text shown is the text spoken.

   Before the submit nothing here knows whether a choice is right: the functions of that part take no
   argument that could tell, and an accused person's feeling grows only with how many exhibits were put
   in front of them. The guilty and the innocent use the same sentences.
   ===================================================================== */

export const EMOTIONS = ["neutral", "defensive", "nervous", "angry", "shaken", "sad", "crying", "breakdown"] as const;
export type Emotion = (typeof EMOTIONS)[number];
export const DRAFT_SCENES = ["gathering", "accusation", "confrontation", "reconstruction", "seal"] as const;
export type DraftScene = (typeof DRAFT_SCENES)[number];
export type Scene = DraftScene | "breaking_point" | "truth";

export interface Line {
  line_id: string;
  scene: Scene;
  speaker: "narrator" | "person";
  person_id: string | null;
  text: string;
  emotion: Emotion;
}

export const narrator = (line_id: string, scene: Scene, text: string): Line => ({ line_id, scene, speaker: "narrator", person_id: null, text, emotion: "neutral" });
export const spoken = (line_id: string, scene: Scene, person_id: string, text: string, emotion: Emotion): Line => ({ line_id, scene, speaker: "person", person_id, text, emotion });

const pick = (options: string[], seed: string) => options[createHash("sha1").update(seed).digest()[0] % options.length];
const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const sentence = (t: string) => (/[.!?…]["'”’)]?$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

const MAX_SPOKEN = 320;
/** whole sentences up to the length one line may have */
export function excerpt(text: string, max = MAX_SPOKEN): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 60 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}
/** a long text as lines of whole sentences */
export function paragraphs(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split(/\n+/)) {
    let line = "";
    for (const part of block.replace(/\s+/g, " ").trim().split(/(?<=[.!?]["”’)]?)\s+(?=["“‘(]?[A-Z0-9])/)) {
      if (line && line.length + part.length + 1 > MAX_SPOKEN) { out.push(line); line = ""; }
      line = line ? `${line} ${part}` : part;
    }
    if (line) out.push(line);
  }
  return out;
}

const clock = new Intl.DateTimeFormat("en-US", { timeZone: DEFAULT_TZ, hour: "numeric", minute: "2-digit" });
export const clockTime = (d: Date) => clock.format(d).replace(/\u202f/g, " ");

/* ------------------------------------------------ what a person has said */

export interface Claim { key: string; text: string; source: "alibi" | "statement" | "interview" }
const MAX_CLAIMS = 12;

/** Claims the player can challenge: only what this person already told this player (all of it visible to him). */
export function claimsOf(p: { statedAlibi: string | null; statements: { id: string; text: string }[]; facts: { id: string; text: string }[] }): Claim[] {
  const out: Claim[] = [];
  if (p.statedAlibi?.trim()) out.push({ key: "alibi", text: excerpt(p.statedAlibi), source: "alibi" });
  for (const st of p.statements) {
    const answers = [...st.text.matchAll(/^\s*A:\s*([\s\S]*?)(?=\n\s*Q:|(?![\s\S]))/gm)].map((m) => m[1].trim()).filter(Boolean);
    if (answers.length) answers.forEach((a, i) => out.push({ key: `statement:${st.id}:${i + 1}`, text: excerpt(a), source: "statement" }));
    else if (st.text.trim()) out.push({ key: `statement:${st.id}`, text: excerpt(st.text), source: "statement" });
  }
  for (const f of p.facts) out.push({ key: `fact:${f.id}`, text: excerpt(f.text), source: "interview" });
  return out.slice(0, MAX_CLAIMS);
}

export const claimLine = (personId: string, name: string, c: Claim): Line =>
  // an alibi of the case file is written about the person ("at home in Rafidia"), so the narrator reads it
  c.source === "alibi" ? narrator(`claim:${personId}:${c.key}`, "confrontation", sentence(`${name}'s alibi, as recorded: ${c.text}`))
    : spoken(`claim:${personId}:${c.key}`, "confrontation", personId, c.text, "neutral");

/* ------------------------------------------------------ before the submit */

export const gatheringLines = (caseTitle: string): Line[] => [
  narrator("gathering:1", "gathering", `Everyone connected to ${sentence(caseTitle)}`),
  narrator("gathering:2", "gathering", "Every statement has been heard. Every room has been searched. Now they stand before you."),
  narrator("gathering:3", "gathering", "Choose who will answer for this crime."),
];

const ACCUSED = [
  "You're accusing me? I have answered every question you asked.",
  "Me? Think carefully before you say that in front of everyone.",
  "So this is why you called us here. You've made a mistake.",
];
export const accusationLine = (personId: string): Line => spoken(`accuse:${personId}`, "accusation", personId, pick(ACCUSED, personId), "defensive");

const REPLIES: { emotion: Emotion; lines: string[] }[] = [
  { emotion: "defensive", lines: ["That doesn't prove anything. I already told you what happened.", "You're reading too much into this. I stand by what I said.", "Anyone could look at that and see something different."] },
  { emotion: "nervous", lines: ["I... I don't know what you want me to say about that.", "Look, I... I've told you everything I remember.", "Wait. Just give me a moment. That isn't how it looks."] },
  { emotion: "angry", lines: ["How many times do I have to answer this? I gave you my statement!", "Enough! You put things on that screen and expect me to fall apart?", "You had already decided before I walked in here!"] },
  { emotion: "shaken", lines: ["Please... just stop for a moment.", "I can't think with everyone staring at me like this.", "I said what I said. Please, let me breathe."] },
  { emotion: "sad", lines: ["I have nothing more to add. You've made up your mind.", "Do you have any idea what this is doing to me?", "Whatever I say now, it won't change how you look at me."] },
];
/** the `n`th time this person is confronted (1, 2, 3 …). Only the count matters, never which exhibit it is. */
export function replyTo(personId: string, n: number): { text: string; emotion: Emotion } {
  const step = REPLIES[Math.min(n, REPLIES.length) - 1];
  return { emotion: step.emotion, text: pick(step.lines, `${personId}:${n}`) };
}

export function eventLine(e: { id: string; at: Date; end: Date | null; precision: string; title: string }): Line {
  const when = e.precision === "range" && e.end ? `Between ${clockTime(e.at)} and ${clockTime(e.end)}` : `${e.precision === "approx" ? "At around" : "At"} ${clockTime(e.at)}`;
  return narrator(`event:${e.id}`, "reconstruction", `${when}: ${sentence(e.title)}`);
}

export const sealLines = (): Line[] => [
  narrator("seal:1", "seal", "This is your account of what happened. Once it is sealed, it can never be changed."),
];

/* ------------------------------------------------------- after the submit */

const WHY: Record<PartialReason, string> = {
  missing_culprit: "Someone else who shares the guilt was never named.",
  innocent_accused: "But an innocent person was made to stand beside the guilty.",
  weak_evidence: "You named the right person, but the evidence you chose is not enough to prove it.",
  weak_timeline: "But your account of that night does not hold together.",
};

export function verdictLines(r: {
  outcome: Outcome; reasons: PartialReason[];
  correct: { id: string; name: string; confession: string[] }[]; innocent: { id: string; name: string }[]; missed: { id: string; name: string }[];
}): Line[] {
  const out: Line[] = [];
  const S = "breaking_point" as const;
  if (r.outcome === "wrong") {
    r.innocent.forEach((p) => out.push(spoken(`innocent:${p.id}`, S, p.id, pick(["I told you. It wasn't me.", "You were wrong about me. I hope you can live with that."], p.id), "sad")));
    out.push(narrator("outcome:1", S, r.correct.length ? "One name was right. It was lost among the innocent people you accused with it." : "The hall falls silent. The wrong person was made to answer for this crime."));
    if (r.missed.length) out.push(narrator("outcome:2", S, `The truth was standing in this room all along: ${list(r.missed.map((p) => p.name))}.`));
    return out;
  }
  if (r.outcome === "partial") {
    r.correct.forEach((p) => out.push(spoken(`culprit:${p.id}`, S, p.id, r.reasons.includes("weak_evidence") ? "You can say my name. You can't prove it." : "You think this is the whole story?", r.reasons.includes("weak_evidence") ? "angry" : "shaken")));
    r.innocent.forEach((p) => out.push(spoken(`innocent:${p.id}`, S, p.id, "I told you. It wasn't me.", "sad")));
    r.reasons.forEach((x, i) => out.push(narrator(`outcome:${i + 1}`, S, WHY[x])));
    if (r.missed.length) out.push(narrator("outcome:5", S, `The one you did not name: ${list(r.missed.map((p) => p.name))}.`));
    return out;
  }
  // a confession only in the words the case file gives this person; without them the person breaks down and the narrator tells the truth
  for (const p of r.correct) {
    out.push(spoken(`culprit:${p.id}`, S, p.id, "Stop. Please... stop.", "breakdown"));
    p.confession.forEach((t, i) => out.push(spoken(`confession:${p.id}:${i + 1}`, S, p.id, excerpt(t), "crying")));
  }
  out.push(narrator("outcome:1", S, `The evidence holds. ${list(r.correct.map((p) => p.name))} ${r.correct.length > 1 ? "are" : "is"} responsible.`));
  return out;
}

export function truthLines(narrative: string, events: { id: string; title: string; at: Date | null }[], overall: number): Line[] {
  return [
    ...paragraphs(narrative).map((t, i) => narrator(`truth:${i + 1}`, "truth", t)),
    ...events.map((e) => narrator(`true_event:${e.id}`, "truth", e.at ? `At ${clockTime(e.at)}: ${sentence(e.title)}` : sentence(e.title))),
    narrator("score:1", "truth", `Your investigation is closed. Final score: ${Math.round(overall)} out of 100.`),
  ];
}
