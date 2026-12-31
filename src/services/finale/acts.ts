/* =====================================================================
   What kind of act an event's title describes: a closed list, no AI.

   Used only to REFUSE a match between a true event and the player's: "Omar leaves the alley" is not
   "Omar strikes Rami", even at the same minute, by the same person, from the same exhibit. A title with
   no known verb is never refused for its words, so the player's own way of writing is not punished.
   ===================================================================== */

const ACTS: Record<string, RegExp> = {
  arrive: /^(enter|arriv|park|open|access|sign|unlock|(?:re)?turn|came$|come|walk|badge|swip|went$|goes$|go$)/,
  leave: /^(leav|left$|exit|flee|fled|lock|depart|escap|run$|ran$|runs$)/,
  attack: /^(kill|murder|stab|str[iu]ck|strik|hit$|hits$|attack|push|inject|poison|shot|shoot|strangl|assault|beat|fight|fought|suffocat)/,
  take: /^(steal|stole|theft|took|take|remov|rob|download|cop(?:y|ie))/,
  tamper: /^(delet|destroy|eras|alter|falsif|forg|clon|tamper|chang|wip)/,
  talk: /^(call|phon|text|messag|told|tell|inform|post|argu|spoke|speak|met$|meet)/,
  find: /^(find|found|discover)/,
};
const NEGATED = /\b(not|never)\b|n['’]t\b/i;

const actsIn = (title: string) => {
  const words = title.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return new Set(Object.keys(ACTS).filter((a) => words.some((w) => ACTS[a].test(w))));
};

/** true when both titles say what happened and it is not the same kind of act, or the player's denies it */
export function describesAnotherAct(truth: string, player: string): boolean {
  if (NEGATED.test(player) && !NEGATED.test(truth)) return true;
  const a = actsIn(truth), b = actsIn(player);
  return a.size > 0 && b.size > 0 && ![...a].some((x) => b.has(x));
}
