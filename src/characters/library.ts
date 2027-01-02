/* The choice of a 3D character for every person of a case.
   The web has the models (public/finale/characters/manifest.json); this is what the choice needs to know of them.
   A model added there is added here at the END of the list, or nobody is ever given it by themselves.
   Same rules as Qadiya_web/src/finale/library.ts. Nothing is random and nothing here knows who did it. */
export interface Base { id: string; sex: "male" | "female"; age: [number, number]; build: "slim" | "average" | "heavy"; skin: string; styles: string[]; features: string[]; /** what the model has when nothing is said */ wears: { hair?: string; facial_hair?: "beard" | "mustache"; glasses?: boolean } }
export interface Look {
  base_id?: string; sex?: "male" | "female"; build?: "slim" | "average" | "heavy" | "muscular"; skin_tone?: string; hair_style?: string;
  facial_hair?: string; headwear?: string; glasses?: boolean;
}
export interface CastPerson { id: string; age: number | null; look: Look }

export const BASES: Base[] = [
  {"id": "male_48", "sex": "male", "age": [42, 55], "build": "average", "skin": "#957361", "styles": ["short"], "features": ["beard", "mustache", "glasses"], "wears": {}},
  {"id": "m_60_a", "sex": "male", "age": [55, 72], "build": "heavy", "skin": "#89776c", "styles": ["short"], "features": ["beard", "mustache", "glasses"], "wears": {"facial_hair": "beard"}},
  {"id": "m_24_a", "sex": "male", "age": [17, 28], "build": "slim", "skin": "#c59d85", "styles": ["short"], "features": ["beard", "mustache", "glasses"], "wears": {}},
  {"id": "m_34_a", "sex": "male", "age": [26, 41], "build": "average", "skin": "#856a57", "styles": ["short"], "features": ["beard", "mustache", "glasses"], "wears": {"facial_hair": "beard"}},
  {"id": "m_42_a", "sex": "male", "age": [35, 52], "build": "heavy", "skin": "#8f7161", "styles": ["short"], "features": ["beard", "mustache", "glasses"], "wears": {"facial_hair": "mustache"}},
  {"id": "f_30_a", "sex": "female", "age": [25, 42], "build": "slim", "skin": "#b98d73", "styles": ["long", "bob", "bun"], "features": ["glasses", "hijab"], "wears": {}},
  {"id": "f_22_a", "sex": "female", "age": [17, 27], "build": "slim", "skin": "#bc8d74", "styles": ["long", "bob", "bun"], "features": ["glasses", "hijab"], "wears": {"hair": "long"}},
  {"id": "f_38_a", "sex": "female", "age": [31, 44], "build": "average", "skin": "#ad8160", "styles": ["long", "bob", "bun"], "features": ["glasses", "hijab"], "wears": {"hair": "bun"}},
  {"id": "f_48_a", "sex": "female", "age": [42, 56], "build": "heavy", "skin": "#aa816b", "styles": ["bob", "long", "bun"], "features": ["glasses", "hijab"], "wears": {"hair": "bob", "glasses": true}},
  {"id": "f_66_a", "sex": "female", "age": [57, 75], "build": "average", "skin": "#b99d8a", "styles": ["bun", "bob", "long"], "features": ["glasses", "hijab"], "wears": {"hair": "bun"}},
] as Base[];
/** Cases published before the choice was saved with the case choose among these only, so a new model never changes a face in them. */
const FIRST_LIBRARY = 10;

const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); return (h ^ (h >>> 15)) >>> 0; };
const rgb = (hex: string) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim()); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const apart = (a: string, b: string) => { const p = rgb(a), q = rgb(b); return p && q ? Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) / 441 : 0; };
const BODY = { slim: -1, average: 0, muscular: 0.45, heavy: 1 };
const hasStyle = (b: Base, want: string) => want === "bald" || b.styles.includes(want) || (want === "short" && b.styles.includes("bob"));

/** How badly a model fits (0 = perfectly). Sex and headscarf are conditions, not points: null = never. */
function misfit(p: CastPerson, b: Base): number | null {
  const a = p.look;
  if (a.sex && b.sex !== a.sex) return null;
  if (a.headwear === "hijab" && !b.features.includes("hijab")) return null;
  let x = 0;
  if (p.age !== null) x += Math.max(0, b.age[0] - p.age, p.age - b.age[1]) * 3 + Math.abs(p.age - (b.age[0] + b.age[1]) / 2) * 0.3;
  if (a.skin_tone) x += apart(a.skin_tone, b.skin) * 25;
  if (a.build) x += 4 * Math.abs(BODY[a.build] - BODY[b.build]);
  if (a.facial_hair && a.facial_hair !== "none" && !b.features.includes(a.facial_hair)) x += 6;
  if (a.glasses && !b.features.includes("glasses")) x += 6;
  if (a.hair_style && a.headwear !== "hijab" && !hasStyle(b, a.hair_style)) x += 3;
  return x;
}
/** The same as a number that always exists: nobody of the right kind = somebody of the same sex, then anybody. */
const price = (p: CastPerson, b: Base) => (misfit(p, b) ?? (!p.look.sex || b.sex === p.look.sex ? 500 : 1000)) + hash(`${p.id}/${b.id}`) * 1e-12;

/** The cheapest way to give every row a column of its own (Hungarian method; at least as many columns as rows). */
function assign(cost: number[][]): number[] {
  const n = cost.length, k = cost[0]?.length ?? 0;
  const u = new Array<number>(n + 1).fill(0), v = new Array<number>(k + 1).fill(0), row = new Array<number>(k + 1).fill(0), way = new Array<number>(k + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    row[0] = i;
    let j0 = 0;
    const min = new Array<number>(k + 1).fill(Infinity), used = new Array<boolean>(k + 1).fill(false);
    do {
      used[j0] = true;
      let step = Infinity, j1 = 0;
      const r = row[j0];
      for (let j = 1; j <= k; j++) if (!used[j]) {
        const c = cost[r - 1][j - 1] - u[r] - v[j];
        if (c < min[j]) { min[j] = c; way[j] = j0; }
        if (min[j] < step) { step = min[j]; j1 = j; }
      }
      for (let j = 0; j <= k; j++) if (used[j]) { u[row[j]] += step; v[j] -= step; } else min[j] -= step;
      j0 = j1;
    } while (row[j0] !== 0);
    do { const j1 = way[j0]; row[j0] = row[j1]; j0 = j1; } while (j0);
  }
  const out = new Array<number>(n).fill(0);
  for (let j = 1; j <= k; j++) if (row[j]) out[row[j] - 1] = j - 1;
  return out;
}

/** What it costs to give two people one face: as much as being about thirteen years off. */
const SHARED_FACE = 40;
/** Everybody of a case, seen together: the faces that fit best over all, one face for two people only when nothing
    else fits. A model chosen by hand (look.base_id) stays. The order of the list does not matter. */
export function chooseCast(people: CastPerson[], bases = BASES.slice(0, FIRST_LIBRARY)): Map<string, Base> {
  const known = new Map(BASES.map((b) => [b.id, b])), chosen = new Map<string, Base>(), worn = new Map<string, number>();
  const all = [...people].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  for (const p of all) {
    const b = known.get(p.look.base_id ?? "");
    if (b) { chosen.set(p.id, b); worn.set(b.id, (worn.get(b.id) ?? 0) + 1); }
  }
  const open = all.filter((p) => !chosen.has(p.id));
  const places = bases.flatMap((b) => open.map((_, k) => ({ b, extra: SHARED_FACE * (k + (worn.get(b.id) ?? 0)) })));
  assign(open.map((p) => places.map(({ b, extra }) => price(p, b) + extra))).forEach((j, i) => chosen.set(open[i].id, places[j].b));
  return chosen;
}

/** The hair, beard and glasses this model shows for a look: what was asked for, or what the model has by itself.
    Written out, so that every scene draws the same without knowing the model. */
export function dressed(look: Look, b: Base) {
  const style = look.hair_style ?? b.wears.hair ?? b.styles[0];
  return {
    hair_style: (hasStyle(b, style) ? (style === "short" && !b.styles.includes("short") ? "bob" : style) : (b.wears.hair ?? b.styles[0])) as "short" | "long" | "bald" | "bob" | "bun",
    facial_hair: (look.facial_hair ?? b.wears.facial_hair ?? "none") as "none" | "beard" | "mustache",
    glasses: look.glasses ?? b.wears.glasses ?? false,
  };
}
