import { describe, it, expect } from "vitest";
import {
  allowedFacts,
  buildInterviewPrompt,
  parseInterviewReply,
  type PromptFact,
} from "../../src/services/interrogation.prompt.js";

const facts: PromptFact[] = [
  { knowledge_id: 1n, fact_text: "I work as the accountant at Amer Trading.", disclosure: "free", is_truthful: true },
  { knowledge_id: 2n, fact_text: "I was at home all evening.", disclosure: "free", is_truthful: false },
  { knowledge_id: 3n, fact_text: "I sent Yousef the email about the ledger.", disclosure: "on_confront", is_truthful: true },
  { knowledge_id: 4n, fact_text: "I hit Yousef with the hammer.", disclosure: "never", is_truthful: true },
];

const person = {
  full_name: "Fadi Zaid",
  age: 38,
  occupation: "Accountant",
  relation_to_victim: "Employee",
  status_label: "Person of Interest",
  bio: null,
  stated_alibi: "At home",
  personality_prompt: "Nervous, polite, avoids eye contact.",
  speaking_style: "Short formal sentences.",
};

function build(revealed: bigint[], confrontation?: Parameters<typeof buildInterviewPrompt>[0]["confrontation"]) {
  return buildInterviewPrompt({
    caseTitle: "The Ledger",
    person,
    statements: [{ title: "Statement", statement_text: "I left the office at 17:00.", recorded_at: null }],
    facts,
    revealed: new Set(revealed),
    history: [],
    question: "Where were you last night?",
    confrontation,
  });
}

const everything = (p: ReturnType<typeof build>) => p.system + "\n" + p.turns.map((t) => t.text).join("\n");

describe("interrogation prompt", () => {
  it("normal question: free facts and lies only", () => {
    const p = build([]);
    const text = everything(p);
    expect(text).toContain("accountant at Amer Trading");
    expect(text).toContain("at home all evening");
    expect(text).not.toContain("email about the ledger");
    expect(text).not.toContain("hammer");
  });

  it("never-facts never reach the prompt, even when marked revealed", () => {
    expect(everything(build([3n, 4n]))).not.toContain("hammer");
  });

  it("on_confront fact appears only after it was revealed", () => {
    expect(allowedFacts(facts, new Set()).map((f) => f.knowledge_id)).toEqual([1n, 2n]);
    expect(allowedFacts(facts, new Set([3n])).map((f) => f.knowledge_id)).toEqual([1n, 2n, 3n]);
    expect(everything(build([3n]))).toContain("email about the ledger");
  });

  it("a confrontation that reveals nothing tells the character not to admit anything", () => {
    const p = build([], { evidence_title: "Photo of the desk", evidence_description: null, newly_revealed: [] });
    const last = p.turns[p.turns.length - 1].text;
    expect(last).toContain("Photo of the desk");
    expect(last).toContain("without admitting anything new");
    expect(everything(p)).not.toContain("email about the ledger");
  });

  it("the reply keeps only fact numbers that were in the prompt", () => {
    const p = build([]);
    const out = parseInterviewReply({ reply: "  I was home.  ", used_fact_ids: [2, 3, 99, "1"] }, p.idMap);
    expect(out.reply).toBe("I was home.");
    expect(out.usedKnowledgeIds).toEqual([2n]);
    expect(out.mood).toBe("calm");
  });

  it("only someone hiding something gets nervous or confesses", () => {
    const innocent: PromptFact[] = [
      { knowledge_id: 9n, fact_text: "I saw a car at 21:00.", disclosure: "free", is_truthful: true },
    ];
    const p = buildInterviewPrompt({
      caseTitle: "The Ledger",
      person: { ...person, full_name: "Rasha Odeh" },
      statements: [],
      facts: innocent,
      revealed: new Set(),
      history: [],
      question: "Did you do it?",
    });
    expect(p.hasSecrets).toBe(false);
    expect(p.system).toContain("never \"nervous\"");
    expect(parseInterviewReply({ reply: "No!", mood: "nervous", used_fact_ids: [] }, p.idMap, p.hasSecrets).mood).toBe("defensive");
    expect(parseInterviewReply({ reply: "No.", mood: "sad", used_fact_ids: [] }, p.idMap, p.hasSecrets).mood).toBe("sad");

    const guilty = build([]);
    expect(guilty.hasSecrets).toBe(true);
    expect(guilty.system).toContain("stumble");
    expect(parseInterviewReply({ reply: "I... I", mood: "nervous", used_fact_ids: [] }, guilty.idMap, guilty.hasSecrets).mood).toBe("nervous");
  });

  it("mood: known values pass, anything else becomes calm", () => {
    const p = build([]);
    expect(parseInterviewReply({ reply: "Fine.", mood: "nervous", used_fact_ids: [] }, p.idMap).mood).toBe("nervous");
    expect(parseInterviewReply({ reply: "Fine.", mood: "furious", used_fact_ids: [] }, p.idMap).mood).toBe("calm");
  });

  it("history starts with the investigator and system lines are dropped", () => {
    const p = buildInterviewPrompt({
      caseTitle: "The Ledger",
      person,
      statements: [],
      facts,
      revealed: new Set(),
      history: [
        { sender_type: "person", message_text: "Hello." },
        { sender_type: "system", message_text: "Interview started" },
        { sender_type: "investigator", message_text: "Who are you?" },
        { sender_type: "person", message_text: "Fadi." },
      ],
      question: "What do you do?",
    });
    expect(p.turns.map((t) => t.role)).toEqual(["user", "model", "user"]);
  });
});
