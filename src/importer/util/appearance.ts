export interface Appearance {
  sex?: "male" | "female";
  build?: "slim" | "average" | "heavy" | "muscular";
  skin_tone?: string;
  hair_style?: "short" | "long" | "bald";
  hair_color?: string;
  facial_hair?: "none" | "beard" | "mustache";
  headwear?: "none" | "hijab";
  headwear_color?: string;
  glasses?: boolean;
  shirt_color?: string;
}

const COLORS: Record<string, string> = {
  red: "#9E2A2B", maroon: "#6E1F2A", burgundy: "#6E1F2A", pink: "#C97B8E", orange: "#C66A2B",
  yellow: "#C9A227", beige: "#CDB894", cream: "#E3D7BC", green: "#3F6B4A", olive: "#6B6B3A",
  blue: "#2D5A88", navy: "#23324F", purple: "#6A4C8C", brown: "#6B4A32", black: "#1F2024",
  white: "#E8E8E8", grey: "#6B6E76", gray: "#6B6E76",
  "أحمر": "#9E2A2B", "احمر": "#9E2A2B", "زهري": "#C97B8E", "برتقالي": "#C66A2B", "أصفر": "#C9A227",
  "اصفر": "#C9A227", "بيج": "#CDB894", "أخضر": "#3F6B4A", "اخضر": "#3F6B4A", "أزرق": "#2D5A88",
  "ازرق": "#2D5A88", "كحلي": "#23324F", "بنفسجي": "#6A4C8C", "بني": "#6B4A32", "أسود": "#1F2024",
  "اسود": "#1F2024", "أبيض": "#E8E8E8", "ابيض": "#E8E8E8", "رمادي": "#6B6E76",
};

const HAIR: [RegExp, string][] = [
  [/\b(blonde?|golden)\b|أشقر|اشقر|شقراء/, "#D8B46A"],
  [/\b(ginger|red(dish)?|auburn)\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|أصهب|احمر الشعر/, "#A0452A"],
  [/\b(grey|gray|white|silver)\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|شعر[^,.،]*(رمادي|أبيض|ابيض|شايب)|شايب/, "#9A9A9A"],
  [/\blight[- ]brown\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|بني فاتح/, "#8A6A4A"],
  [/\b(dark[- ])?brown\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|شعر[^,.،]*بني/, "#4A3326"],
  [/\bblack\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|شعر[^,.،]*(أسود|اسود)/, "#1E1A18"],
];

const SKIN: [RegExp, string][] = [
  [/\b(fair|pale|light)[- ]skin|\bskin[^,.;]*\b(fair|pale|light)\b|بشرة[^,.،]*(فاتحة|بيضاء)/, "#E8C4A8"],
  [/\b(olive|medium|tan(ned)?)[- ]skin|\bskin[^,.;]*\b(olive|medium|tan(ned)?)\b|بشرة[^,.،]*(حنطية|قمحية)/, "#C9946F"],
  [/\b(dark|brown|deep)[- ]skin|\bskin[^,.;]*\b(dark|brown|deep)\b|بشرة[^,.،]*(سمراء|غامقة)/, "#8D5A3B"],
];

const CLOTHES = "shirt|t-shirt|jacket|dress|sweater|top|coat|hoodie|suit|blouse|uniform|abaya|قميص|جاكيت|فستان|بلوزة|كنزة|معطف|بدلة|عباية|عباءة";

function colorBefore(text: string, nouns: string): string | undefined {
  const names = Object.keys(COLORS).sort((a, b) => b.length - a.length).join("|");
  const en = new RegExp(`\\b(${names})\\s+(?:[a-z-]+\\s+)?(?:${nouns})\\b`, "i").exec(text);
  if (en) return COLORS[en[1].toLowerCase()];
  const ar = new RegExp(`(?:${nouns})\\s+(${names})`).exec(text);
  return ar ? COLORS[ar[1]] : undefined;
}

export function parseAppearance(raw: string | null | undefined): Appearance | null {
  const text = (raw ?? "").trim();
  if (!text || text === "—" || text === "-") return null;
  const t = text.toLowerCase();
  const a: Appearance = {};

  if (/\b(woman|female|girl|lady)\b|امرأة|امراة|سيدة|فتاة|بنت|أنثى|انثى/.test(t)) a.sex = "female";
  else if (/\b(man|male|boy|gentleman)\b|رجل|شاب|ذكر|ولد/.test(t)) a.sex = "male";

  if (/\b(slim|thin|skinny|slender)\b|نحيف|نحيفة|رفيع/.test(t)) a.build = "slim";
  else if (/\b(heavy|overweight|fat|chubby|plump|stocky)\b|ممتلئ|ممتلئة|سمين|سمينة|بدين/.test(t)) a.build = "heavy";
  else if (/\b(muscular|athletic|strong)\b|عضلي|رياضي/.test(t)) a.build = "muscular";
  else if (/\b(average build|medium build|normal build)\b|متوسط البنية/.test(t)) a.build = "average";

  if (/\bbald\b|أصلع|اصلع/.test(t)) a.hair_style = "bald";
  else if (/\blong\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|شعر[^,.،]*طويل/.test(t)) a.hair_style = "long";
  else if (/\bshort\b(?=\s+(?:[a-z-]+\s+){0,2}hair\b)|شعر[^,.،]*قصير/.test(t)) a.hair_style = "short";

  for (const [re, hex] of HAIR) if (re.test(t)) { a.hair_color = hex; break; }
  for (const [re, hex] of SKIN) if (re.test(t)) { a.skin_tone = hex; break; }

  if (/\bclean[- ]shaven\b|بدون لحية|حليق/.test(t)) a.facial_hair = "none";
  else if (/\bbeard(ed)?\b|لحية|ملتحي/.test(t)) a.facial_hair = "beard";
  else if (/\bmou?stache\b|شنب|شارب/.test(t)) a.facial_hair = "mustache";

  if (/\b(hijab|headscarf|head scarf)\b|حجاب|محجبة/.test(t)) {
    a.headwear = "hijab";
    const c = colorBefore(t, "hijab|headscarf|head scarf|حجاب");
    if (c) a.headwear_color = c;
  }

  if (/\b(glasses|spectacles|eyeglasses)\b|نظارة|نظارات/.test(t)) a.glasses = true;

  const shirt = colorBefore(t, CLOTHES);
  if (shirt) a.shirt_color = shirt;

  return Object.keys(a).length ? a : null;
}
