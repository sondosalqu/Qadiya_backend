import { timingSafeEqual } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";

const unlockKey = (clueId: bigint) => `unlock:${clueId}`;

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

export async function isLockedFor(progressId: bigint, clueId: bigint) {
  if (!(await getLockPassword(clueId))) return false;
  return !(await isUnlockedFor(progressId, clueId));
}


const openKey = (clueId: bigint) => `open_container:${clueId}`;


export async function recordContainerOpen(
  progressId: bigint,
  container: { clue_id: bigint; title: string; evidence_id: bigint | null },
) {
  const progress = await prisma.case_progress.findUnique({
    where: { progress_id: progressId },
    select: { points_remaining: true },
  });
  try {
    await prisma.progress_activity.create({
      data: {
        progress_id: progressId,
        action_type: "open_container",
        points_delta: 0,
        points_after: progress?.points_remaining ?? 0,
        ref_evidence_id: container.evidence_id,
        description: `Opened ${container.title}`.slice(0, 255),
        idempotency_key: openKey(container.clue_id),
      },
    });
  } catch (err) {

    if ((err as { code?: string })?.code !== "P2002") throw err;
  }
}


export async function hasOpenedContainer(progressId: bigint, clueId: bigint) {
  const row = await prisma.progress_activity.findFirst({
    where: { progress_id: progressId, idempotency_key: openKey(clueId) },
    select: { activity_id: true },
  });
  return !!row;
}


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

function samePassword(given: string, expected: string) {
  const a = Buffer.from(given.trim().toLowerCase());
  const b = Buffer.from(expected.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function tryUnlock(progressId: bigint, clueId: bigint, title: string, password: string) {
  const expected = await getLockPassword(clueId);
  if (!expected || (await isUnlockedFor(progressId, clueId))) return; 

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
    if ((err as { code?: string })?.code !== "P2002") throw err;
  }
}
