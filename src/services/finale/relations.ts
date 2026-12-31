/* =====================================================================
   Can a connection of the player's board be compared with a relationship of the solution?

   The solution keeps the verb of the case file ("killed", "forged", "owed money to"); the board has 7 fixed
   types ("seen_with", "owns" ...) and "custom" with the player's own label. No fixed type says "killed" or
   "forged", so names are never compared: both sides are put in one closed list of kinds.
     - a verb of the solution → the first kind it names. No kind → the relationship cannot be graded fairly
       and is left out (never counted against the player).
     - the player's label → its kind only when it names exactly one: "killed and helped and paid" names three
       and earns nothing for the type.
     - a fixed type → the kinds it can honestly mean. "related_to", "mentions", "found_at" and "contradicts"
       say nothing about what happened between two people: they earn the link, not the type.
   ===================================================================== */

export const RELATION_KINDS = [
  "harmed", "threatened", "helped", "paid", "owed", "forged", "destroyed", "took", "delivered", "discovered", "informed", "met", "owned", "related",
] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

const WORDS: Record<RelationKind, RegExp> = {
  harmed: /^(kill|murder|poison|stab|str[iu]ck|strike|attack|shot|shoot|strangl|suffocat|assault|injur|hurt|harm|push|drown|beat|hit$|hits$)/,
  threatened: /^(threat|blackmail|extort|intimidat)/,
  helped: /^(help|assist|aid|abet|accomplice|conspir|collud|protect|cover)/,
  paid: /^(paid|pay|brib|hire|fund)/,
  owed: /^(owe|owing|debt|borrow|lent|lend|loan)/,
  forged: /^(forg|falsif|fak|counterfeit|alter|tamper|manipulat|clon|spoof)/,
  destroyed: /^(delet|destroy|eras|burn|hid$|hide|hiding|conceal)/,
  took: /^(steal|stole|theft|took|take|remov|rob)/,
  delivered: /^(deliver|sold|sell|gave|give|send|sent|ship|transport|organi[sz]|smuggl)/,
  discovered: /^(discover|found|find|uncover|expos|witness|saw$|notic)/,
  informed: /^(inform|told|tell|call|warn|report|notif|messag)/,
  met: /^(met$|meet|visit|accompan)/,
  owned: /^(own|possess|belong)/,
  related: /^(marri|married|sibling|brother|sister|parent|father|mother|son$|daughter|cousin|friend|partner|colleague|work)/,
};

const BOARD: Record<string, RelationKind[]> = {
  owns: ["owned"],
  seen_with: ["met"],
  possible_motive: ["threatened", "owed"],
};

const NEGATED = /\b(not|never|no|didn'?t|did not|without)\b/i;
const words = (s: string) => s.toLowerCase().split(/[^a-z']+/).filter(Boolean);

function kindsIn(text: string): RelationKind[] {
  const out: RelationKind[] = [];
  for (const w of words(text)) {
    const k = RELATION_KINDS.find((x) => WORDS[x].test(w));
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

/** the kind of a relationship of the solution, or null when the list has no kind for its verb */
export function kindOfVerb(verb: string): RelationKind | null {
  return NEGATED.test(verb) ? null : kindsIn(verb)[0] ?? null;
}

/** what a connection of the player can mean; `reversed` for "was killed by" (it reads from the other end) */
export function meaningOf(type: string, label: string | null): { kinds: RelationKind[]; reversed: boolean } {
  if (type !== "custom") return { kinds: BOARD[type] ?? [], reversed: false };
  const text = label ?? "";
  if (NEGATED.test(text)) return { kinds: [], reversed: false };
  const kinds = kindsIn(text);
  return { kinds: kinds.length === 1 ? kinds : [], reversed: /\bby\b/i.test(text) };
}

/** labels the finale can offer for a "custom" connection: one per kind, the same for every case and player */
export const RELATION_LABELS: { kind: RelationKind; label: string }[] = [
  { kind: "harmed", label: "attacked or killed" }, { kind: "threatened", label: "threatened" }, { kind: "helped", label: "helped" },
  { kind: "paid", label: "paid" }, { kind: "owed", label: "owed money to" }, { kind: "forged", label: "forged or altered" },
  { kind: "destroyed", label: "destroyed or hid" }, { kind: "took", label: "stole or removed" }, { kind: "delivered", label: "sold or delivered" },
  { kind: "discovered", label: "discovered" }, { kind: "informed", label: "informed" }, { kind: "met", label: "met" },
  { kind: "owned", label: "owned" }, { kind: "related", label: "was a relative or partner of" },
];
