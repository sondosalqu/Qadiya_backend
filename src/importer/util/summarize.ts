/* =====================================================================
   EXTRACTIVE SUMMARY — TextRank (Mihalcea & Tarau, 2004), simplified.

   1. split the text into sentences
   2. link every pair of sentences by how many important words they share
        sim(a, b) = |words(a) ∩ words(b)| / (log|a| + log|b|)
   3. run PageRank on that graph: a sentence is important if it is similar
      to other important sentences
   4. keep the best k sentences, in their original order
   Nothing is invented: the summary is made only of sentences of the file.
   ===================================================================== */

const STOP = new Set(("a an the and or but if of to in on at by for with from as is are was were be been being it its this that these " +
  "those he she they them his her their we you i me my our your not no so than then there here when where which who whom what " +
  "into onto over under after before about also only very more most can could would should will may might has have had do does did").split(" "));

// a full stop after a title or a short form is not the end of a sentence: "Dr. Samir", "approx. 21:00"
// ("No." is a short form only before a number: "Exhibit No. 4" — but "No. I did not go out." is two sentences)
const ABBREV = /\b(?:Dr|Mr|Mrs|Ms|Prof|Det|Sgt|Cpl|Lt|Capt|Col|Insp|Supt|Gen|St|Jr|Sr|approx|vs|e\.g|i\.e)\.$/i;
export function splitSentences(text: string): string[] {
  const parts = text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/);
  const out: string[] = [];
  for (const p of parts) {
    const prev = out[out.length - 1];
    if (prev && (ABBREV.test(prev) || (/\bNo\.$/.test(prev) && /^\d/.test(p)))) out[out.length - 1] += " " + p;   // glue "Dr." to what follows
    else out.push(p);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

export function sentences(text: string): string[] {
  return splitSentences(text).filter((s) => s.length > 20);
}

const words = (s: string) =>
  new Set(s.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)));

export function textRank(text: string, k: number, iterations = 30, damping = 0.85): string[] {
  const sents = sentences(text);
  if (sents.length <= k) return sents;
  const bags = sents.map(words);
  const n = sents.length;

  // weighted similarity graph
  const w: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    let common = 0;
    for (const x of bags[a]) if (bags[b].has(x)) common++;
    const denom = Math.log(bags[a].size + 1) + Math.log(bags[b].size + 1);
    w[a][b] = w[b][a] = denom > 0 ? common / denom : 0;
  }
  const out = w.map((row) => row.reduce((s, x) => s + x, 0));

  // PageRank
  let score = new Array(n).fill(1 / n);
  for (let it = 0; it < iterations; it++) {
    score = score.map((_, a) => (1 - damping) / n +
      damping * w.reduce((s, row, b) => (out[b] > 0 ? s + (row[a] / out[b]) * score[b] : s), 0));
  }

  return score.map((s, idx) => ({ s, idx })).sort((x, y) => y.s - x.s || x.idx - y.idx)
    .slice(0, k).sort((x, y) => x.idx - y.idx).map((x) => sents[x.idx]);
}
