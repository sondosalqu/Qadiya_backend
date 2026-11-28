import { timingSafeEqual } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";

// ─────────────────────────────────────────────────────────────
// قفل الأجهزة (لابتوب، جوال...) بكلمة سر.
//
// - كلمة السر = revealed_text تبع منطقة الجهاز على المسرح.
//   (هاد العمود للأغراض بالمسرح مش مستعمل لإشي تاني، وما بينبعت للمتصفح أبداً)
//   إذا فاضي = الجهاز مش مقفول.
// - "فتحه هاللاعب" = سطر بسجل النشاط progress_activity
//   (action_type = unlock_device، idempotency_key = unlock:<clue_id>)
// ─────────────────────────────────────────────────────────────

const unlockKey = (clueId: bigint) => `unlock:${clueId}`;

/** كلمة سر الجهاز، أو null إذا مش مقفول */
export async function getLockPassword(clueId: bigint): Promise<string | null> {
  const region = await prisma.image_regions.findFirst({
    where: { clue_id: clueId, scene_id: { not: null }, revealed_text: { not: null } },
    select: { revealed_text: true },
  });
  const pw = region?.revealed_text?.trim();
  return pw ? pw : null;
}

export async function isUnlockedFor(progressId: bigint, clueId: bigint) {
  const row = await prisma.progress_activity.findFirst({
    where: { progress_id: progressId, idempotency_key: unlockKey(clueId) },
    select: { activity_id: true },
  });
  return !!row;
}

/** مقفول على هاللاعب؟ (فيه كلمة سر، ولسا ما فتحه) */
export async function isLockedFor(progressId: bigint, clueId: bigint) {
  if (!(await getLockPassword(clueId))) return false;
  return !(await isUnlockedFor(progressId, clueId));
}

// ── حماية من التخمين: 5 محاولات غلط ← استنى 30 ثانية ──
const MAX_FAILS = 5;
const COOLDOWN_MS = 30_000;
const attempts = new Map<string, { fails: number; until: number }>();

function checkCooldown(key: string) {
  const a = attempts.get(key);
  if (a && a.until > Date.now()) {
    const seconds = Math.ceil((a.until - Date.now()) / 1000);
    throw new HttpError(429, `Too many wrong attempts. Try again in ${seconds}s.`, "TOO_MANY_ATTEMPTS");
  }
}

function recordFail(key: string) {
  const a = attempts.get(key) ?? { fails: 0, until: 0 };
  a.fails += 1;
  if (a.fails >= MAX_FAILS) {
    a.fails = 0;
    a.until = Date.now() + COOLDOWN_MS;
  }
  attempts.set(key, a);
}

// مقارنة بدون فرق أحرف كبيرة/صغيرة ومسافات بالأطراف، وبوقت ثابت
function samePassword(given: string, expected: string) {
  const a = Buffer.from(given.trim().toLowerCase());
  const b = Buffer.from(expected.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** بيفحص كلمة السر وبيسجل الفتح. بيرمي خطأ إذا غلط. */
export async function tryUnlock(progressId: bigint, clueId: bigint, title: string, password: string) {
  const expected = await getLockPassword(clueId);
  if (!expected || (await isUnlockedFor(progressId, clueId))) return; // مش مقفول أو مفتوح من قبل

  const key = `${progressId}:${clueId}`;
  checkCooldown(key);
  if (!samePassword(password, expected)) {
    recordFail(key);
    throw new HttpError(422, "Wrong password", "WRONG_PASSWORD");
  }
  attempts.delete(key);

  const progress = await prisma.case_progress.findUnique({
    where: { progress_id: progressId },
    select: { points_remaining: true },
  });
  try {
    await prisma.progress_activity.create({
      data: {
        progress_id: progressId,
        action_type: "unlock_device",
        points_delta: 0,
        points_after: progress?.points_remaining ?? 0,
        description: `Unlocked ${title}`,
        idempotency_key: unlockKey(clueId),
      },
    });
  } catch (err) {
    // طلبين صح بنفس اللحظة: التاني بيصطدم بالـunique، وهاد عادي (مفتوح أصلاً)
    if ((err as { code?: string })?.code !== "P2002") throw err;
  }
}
