import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { BASES, chooseCast, type CastPerson } from "../../src/characters/library.js";
import { resolveLooks, savedLook, sexOfWords } from "../../src/services/character-look.service.js";

const person = (id: string, age: number | null, look: CastPerson["look"] = {}): CastPerson => ({ id, age, look });

describe("the character library", () => {
  it("is the list the web has", () => {
    const file = "../Qadiya_Front1/Qadiya_web/public/finale/characters/manifest.json";
    if (!existsSync(file)) return;                                       // the web is not beside the backend here
    const web = JSON.parse(readFileSync(file, "utf8")).bases as Record<string, unknown>[];
    expect(BASES).toEqual(web.map(({ id, sex, age, build, skin, styles, features, wears }) => ({ id, sex, age, build, skin, styles, features, wears })));
  });

  it("gives everybody a model of their sex, a face of their own, and the same one in any order", () => {
    const people = [person("P-01", 52, { sex: "male" }), person("P-02", 24, { sex: "female", headwear: "hijab" }), person("P-03", 45, { sex: "male", facial_hair: "beard" }),
      person("P-04", 33, { sex: "female" }), person("P-05", 61, { sex: "female", glasses: true })];
    const a = chooseCast(people), b = chooseCast([...people].reverse());
    expect(new Set([...a.values()].map((x) => x.id)).size).toBe(5);
    for (const p of people) {
      expect(a.get(p.id)!.sex).toBe(p.look.sex);
      expect(b.get(p.id)!.id).toBe(a.get(p.id)!.id);
    }
    expect(a.get("P-02")!.features).toContain("hijab");
  });

  it("a model chosen by hand stays, whatever the rest of the case is", () => {
    const wanted = BASES.find((b) => b.sex === "male")!.id;
    const cast = chooseCast([person("P-01", 20, { sex: "male", base_id: wanted }), ...Array.from({ length: 14 }, (_, i) => person(`P-${i + 10}`, 30 + i, { sex: "male" }))]);
    expect(cast.get("P-01")!.id).toBe(wanted);
    expect(cast.size).toBe(15);
  });
});

describe("what the case says about the sex of a person (never the name)", () => {
  it.each([["Wife", "female"], ["The victim's elder brother", "male"], ["Brother of the victim", "male"], ["Business partner", null], ["Friend of his sister", null],
    ["His wife's lawyer", null], ["Sister's husband", "male"], ["Omar", null], ["", null], [null, null]] as const)("%s → %s", (text, sex) => expect(sexOfWords(text)).toBe(sex));
});

it("a saved look keeps what the game knows and drops the rest", () => {
  expect(savedLook({ glasses: true, tattoo: "yes", hair_color: "red", shirt_color: "#aa0000", base_id: "nobody", face_width: 0.4 })).toEqual({ glasses: true, shirt_color: "#AA0000", face_width: 0.4 });
  expect(savedLook({ tattoo: "yes" })).toBeNull();
  expect(savedLook(["glasses"])).toBeNull();
});

describe("the sex of a person", () => {
  const one = (o: Partial<Parameters<typeof resolveLooks>[0][number]>) => { const [r] = resolveLooks([{ key: "P-01", age: 40, voice_name: null, relation_to_victim: null, saved: null, ...o }]); return [r.look.sex, r.sexKnown]; };
  it("is the one of the chosen character, then what is written, then a beard or a hijab, then the voice, then the relation", () => {
    expect(one({ saved: { base_id: "f_38_a", sex: "male" } })).toEqual(["female", true]);
    expect(one({ saved: { sex: "male" }, voice_name: "Kore" })).toEqual(["male", true]);
    expect(one({ saved: { facial_hair: "beard" }, voice_name: "Kore" })).toEqual(["male", true]);
    expect(one({ saved: { headwear: "hijab" } })).toEqual(["female", true]);
    expect(one({ voice_name: "Kore", relation_to_victim: "his brother" })).toEqual(["female", true]);
    expect(one({ relation_to_victim: "wife" })).toEqual(["female", true]);
    expect(one({})[1]).toBe(false);
  });
});
