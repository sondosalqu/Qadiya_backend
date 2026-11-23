import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { toKey } from "./storage.service.js";

// ─────────────────────────────────────────────────────────────
// ملفات جوا الحاويات (أجهزة، أوراق، كتب، كاميرات) ما بتنعرض من /uploads المفتوح.
// اللاعب بياخد رابط موقّع: /api/files/:id?u=<user>&e=<expiry>&s=<signature>
//   - التوقيع بـJWT_SECRET، فما حدا بيقدر يزوّره أو يغيّر الرقم
//   - قبل ما نبعت الملف بنفحص صلاحية اللاعب من جديد (مخفي؟ جهاز مقفول؟)
//   - <img> و <video> ما بيبعتوا Authorization، علشان هيك التوقيع بالرابط
// ─────────────────────────────────────────────────────────────

const HOUR = 3600;
const LIFETIME_HOURS = 6;

export type FileVariant = "file" | "thumb";

function sign(evidenceId: string, userId: string, exp: number, variant: FileVariant) {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`qd-file|${variant}|${evidenceId}|${userId}|${exp}`)
    .digest("base64url")
    .slice(0, 32);
}

/** رابط موقّع لملف حاوية. رابط خارجي (Cloudinary...) بيرجع زي ما هو. */
export function signedFileUrl(
  stored: string | null | undefined,
  evidenceId: bigint | string,
  userId: bigint,
  variant: FileVariant = "file",
): string | null {
  if (!stored) return null;
  if (toKey(stored) === null) return stored;

  // الانتهاء على رأس الساعة: نفس الرابط طول الساعة، فالمتصفح بيقدر يخزّنه
  const now = Math.floor(Date.now() / 1000);
  const exp = (Math.floor(now / HOUR) + 1 + LIFETIME_HOURS) * HOUR;

  const id = evidenceId.toString();
  const u = userId.toString();
  const q = new URLSearchParams({ u, e: String(exp), s: sign(id, u, exp, variant) });
  if (variant === "thumb") q.set("v", "thumb");

  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/files/${id}?${q}`;
}

export function verifyFileSignature(
  evidenceId: string,
  userId: string,
  exp: number,
  variant: FileVariant,
  signature: string,
) {
  if (exp < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(sign(evidenceId, userId, exp, variant));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ─────────────────────────────────────────────────────────────
// منع الوصول المباشر: /uploads/test-usb/note_page_1.png ← 404
// بس للملفات اللي اسمها بينخمّن (seeds). ملفات الاستيراد اسمها UUID عشوائي، وما حدا
// بيوصله رابطها الخام غير الأدمن، فبتضل شغالة لصفحات الأدمن.
// ─────────────────────────────────────────────────────────────

const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;
const normalize = (key: string) => path.posix.normalize(key.replace(/\\/g, "/")).replace(/^\/+/, "").toLowerCase();

let cache: { keys: Set<string>; until: number } | null = null;
let loading: Promise<Set<string>> | null = null;

async function loadProtectedKeys() {
  const rows = await prisma.evidence_items.findMany({
    where: { container_clue_id: { not: null } },
    select: { file_url: true, thumbnail_url: true },
  });
  const keys = new Set<string>();
  for (const row of rows) {
    for (const stored of [row.file_url, row.thumbnail_url]) {
      const key = stored ? toKey(stored) : null;
      if (key && !UUID_NAME.test(path.posix.basename(key))) keys.add(normalize(key));
    }
  }
  return keys;
}

/** مفاتيح ملفات الحاويات اللي ممنوع تنفتح مباشرة (بتتحدث كل دقيقة) */
export async function protectedKeys(): Promise<Set<string>> {
  if (cache && cache.until > Date.now()) return cache.keys;
  loading ??= loadProtectedKeys()
    .then((keys) => {
      cache = { keys, until: Date.now() + 60_000 };
      return keys;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

export async function isProtectedKey(rawPath: string) {
  let key: string;
  try {
    key = normalize(decodeURIComponent(rawPath));
  } catch {
    return false;
  }
  return (await protectedKeys()).has(key);
}
