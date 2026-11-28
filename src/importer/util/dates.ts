/* =====================================================================
   Dates and times written by people → ISO 8601 with the right offset.

   Understands (case-insensitive, extra words such as "approx." ignored):
     October 14, 2026, 22:58        14 October 2026 22:58      Oct 14 2026
     14/10/2026 22:58               14/10 22:58  (year from the case)
     2026-10-14T22:58               22:58  (date from the context)
     10:58 pm  /  11 pm         2155 hrs  /  0650 hours  (police style, only with the word)
   Times in the file are LOCAL (Palestine). The offset (+02:00 / +03:00)
   is computed for that exact day, so summer time is always right.
   ===================================================================== */

export const DEFAULT_TZ = "Asia/Hebron";

export interface ParsedDate {
  iso: string;                                // "2026-10-14T22:58:00+03:00"
  hasTime: boolean;                           // false = only a day was written (time set to 00:00)
  approx: boolean;                            // "approx.", "around", "about", "~"
}

export interface DateContext {
  year?: number;                              // used when the text has no year ("14/10 03:50")
  date?: { y: number; m: number; d: number }; // used when the text is only a time ("22:58")
  tz?: string;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

const pad = (n: number, len = 2) => String(Math.abs(n)).padStart(len, "0");

// offset in minutes of a time zone at a given local date-time
function offsetMinutes(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" });
  // first guess: treat the local time as UTC, read the zone offset there, then correct once
  let guess = Date.UTC(y, m - 1, d, h, mi);
  for (let k = 0; k < 2; k++) {
    const name = fmt.formatToParts(new Date(guess)).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const mm = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
    const off = mm ? (mm[1] === "-" ? -1 : 1) * (Number(mm[2]) * 60 + Number(mm[3] ?? 0)) : 0;
    guess = Date.UTC(y, m - 1, d, h, mi) - off * 60_000;
    if (k === 1) return off;
  }
  return 0;
}

export function toIso(y: number, m: number, d: number, h: number, mi: number, tz = DEFAULT_TZ): string {
  const off = offsetMinutes(y, m, d, h, mi, tz);
  const sign = off < 0 ? "-" : "+";
  return `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(mi)}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

const validDay = (y: number, m: number, d: number) =>
  m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();

// first time of day in a text: "22:58", "22.58", "10:58 pm", "11 pm"
export function parseTime(text: string): { h: number; mi: number } | null {
  const t = text.toLowerCase();
  let best: { h: number; mi: number; at: number } | null = null;
  // police style "2155 hrs" / "0650 hours" / "2155h" — only with the word, so a year or an amount is never a time
  const mil = /\b([01]\d|2[0-3])([0-5]\d)\s*(?:hrs|hours|hr|h)\b/.exec(t);
  if (mil) best = { h: Number(mil[1]), mi: Number(mil[2]), at: mil.index };
  const re = /\b(\d{1,2})(?:[:.](\d{2}))?(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?(?![\d/])/g;
  for (const m of t.matchAll(re)) {
    if (best && m.index! > best.at) break;
    const hasMinutes = m[2] !== undefined;
    const ampm = m[3];
    if (!hasMinutes && !ampm) continue;                   // a bare number is not a time
    let h = Number(m[1]);
    const mi = hasMinutes ? Number(m[2]) : 0;
    if (ampm) {
      if (h < 1 || h > 12) continue;
      if (ampm.startsWith("p") && h < 12) h += 12;
      if (ampm.startsWith("a") && h === 12) h = 0;
    }
    if (h > 23 || mi > 59) continue;
    best = { h, mi, at: m.index! };
    break;
  }
  return best ? { h: best.h, mi: best.mi } : null;
}

export function parseDate(text: string | null | undefined, ctx: DateContext = {}): ParsedDate | null {
  if (!text) return null;
  const t = text.toLowerCase().replace(/[,]/g, " ").replace(/\s+/g, " ").trim();
  const tz = ctx.tz ?? DEFAULT_TZ;
  const approx = /\b(approx\.?|approximately|around|about|circa|ca\.)|~/.test(t);

  let y: number | undefined, m: number | undefined, d: number | undefined;
  let rest = t;
  let r: RegExpExecArray | null;

  if ((r = /\b(\d{4})-(\d{2})-(\d{2})t?/.exec(t))) {                                   // 2026-10-14
    [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  } else if ((r = new RegExp(`\\b${MONTH_RE}\\.? (\\d{1,2})(?:st|nd|rd|th)? (\\d{4})\\b`).exec(t))) {   // October 14 2026
    [m, d, y] = [MONTHS[r[1]], Number(r[2]), Number(r[3])];
  } else if ((r = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH_RE}\\.? (\\d{4})\\b`).exec(t))) {   // 14 October 2026
    [d, m, y] = [Number(r[1]), MONTHS[r[2]], Number(r[3])];
  } else if ((r = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(t))) {                      // 14/10/2026 (day first)
    [d, m, y] = [Number(r[1]), Number(r[2]), Number(r[3])];
  } else if ((r = /\b(\d{1,2})\/(\d{1,2})\b(?!\/)/.exec(t)) && ctx.year) {               // 14/10 + year of the case
    [d, m, y] = [Number(r[1]), Number(r[2]), ctx.year];
  } else if (ctx.date) {                                                                  // only a time
    ({ y, m, d } = ctx.date);
  }
  if (r) rest = t.replace(r[0], " ");
  if (y === undefined || m === undefined || d === undefined || !validDay(y, m, d)) return null;

  const time = parseTime(rest);
  if (!time && !r) return null;                                                           // neither a date nor a time
  return { iso: toIso(y, m, d, time?.h ?? 0, time?.mi ?? 0, tz), hasTime: !!time, approx };
}

// "2026-10-14T22:58:00+03:00" → { y, m, d } (to give context to later times)
export function dayOf(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return { y, m, d };
}
