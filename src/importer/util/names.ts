/* =====================================================================
   NAME RESOLVER — turns the way a person is written into a person key.

     "Omar Khatib"            exact              → P-04   (1.0)
     "O. Khatib"              initial + surname  → P-04   (0.9)
     "Khatib" / "Mr. Rami"    surname / first     → key    (0.8) only if unique
     "Omer Khatib"            fuzzy (Levenshtein) → P-04   (0.7) + the caller warns
   Ambiguous or unknown → no key, with the candidates, so the admin decides.
   ===================================================================== */

export interface KnownPerson { key: string; name: string; aliases: string[] }

export type Resolution =
  | { key: string; confidence: number; how: "exact" | "alias" | "initial" | "surname" | "first" | "fuzzy" }
  | { key: null; candidates: string[] };

const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "det", "sgt", "insp", "inspector", "officer", "ofc",
  "cpl", "chief", "eng", "prof", "sheikh", "haj", "hajj", "detective", "sergeant", "corporal"]);

export function normName(s: string): string[] {
  return s.toLowerCase()
    .replace(/[^a-z؀-ۿ\s'-]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !TITLES.has(w));
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

export class NameResolver {
  constructor(private people: KnownPerson[]) {}

  add(p: KnownPerson) { this.people.push(p); }
  list() { return this.people; }

  resolve(text: string): Resolution {
    const words = normName(text);
    if (!words.length) return { key: null, candidates: [] };
    const joined = words.join(" ");
    const parts = this.people.map((p) => ({ p, w: normName(p.name) }));
    const one = (hits: typeof parts) => (hits.length === 1 ? hits[0].p.key : null);

    // 1. exact
    let k = one(parts.filter((x) => x.w.join(" ") === joined));
    if (k) return { key: k, confidence: 1, how: "exact" };

    // 2. declared alias
    k = one(parts.filter((x) => x.p.aliases.some((a) => normName(a).join(" ") === joined)));
    if (k) return { key: k, confidence: 1, how: "alias" };

    // 3. initial + surname: "o khatib" (surname may have several words: "abu ali")
    if (words.length >= 2 && words[0].length === 1) {
      const sur = words.slice(1).join(" ");
      k = one(parts.filter((x) => x.w[0]?.startsWith(words[0]) && x.w.slice(1).join(" ") === sur));
      if (k) return { key: k, confidence: 0.9, how: "initial" };
    }

    // 4. surname only, or first name only — when unique
    const bySurname = parts.filter((x) => x.w.length > 1 && x.w.slice(1).join(" ") === joined);
    if (bySurname.length === 1) return { key: bySurname[0].p.key, confidence: 0.8, how: "surname" };
    const byFirst = words.length === 1 ? parts.filter((x) => x.w[0] === joined) : [];
    if (byFirst.length === 1) return { key: byFirst[0].p.key, confidence: 0.8, how: "first" };
    if (bySurname.length > 1 || byFirst.length > 1)
      return { key: null, candidates: [...bySurname, ...byFirst].map((x) => x.p.name) };

    // 5. small spelling mistake on the full name
    const scored = parts.map((x) => ({ x, d: levenshtein(x.w.join(" "), joined) })).sort((a, b) => a.d - b.d);
    const limit = Math.min(2, Math.max(1, Math.floor(joined.length * 0.15)));
    if (scored.length && scored[0].d <= limit && (scored.length === 1 || scored[1].d > scored[0].d))
      return { key: scored[0].x.p.key, confidence: 0.7, how: "fuzzy" };

    return { key: null, candidates: scored.filter((s) => s.d <= limit + 1).map((s) => s.x.p.name) };
  }
}
