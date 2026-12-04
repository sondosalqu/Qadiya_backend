import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { requirePlayerProgress, type PlayerScope } from "./player-access.service.js";

/* =====================================================================
   Investigation Points of one player in one case.

   - The balance is case_progress.points_remaining of the player's own progress_id (token + case in
     the URL, never the request). It starts at cases.initial_points (trigger init_points).
   - Points are spent ONLY through the database function qd_spend_points: it locks the player's row,
     reads the cost from the case, refuses when the balance is too low, and writes the ledger
     (progress_activity). The same idempotency key never charges twice, and a key belongs to one
     action only. Nothing here writes points_remaining directly.
   - The ledger shown to the player leaves out what could tell the solution or another record:
     idempotency keys (they carry clue ids, e.g. "open_container:<clue_id>") and the ref_* ids.
   ===================================================================== */

export const PAID_ACTIONS = ["start_interview", "confront", "visual_comparison", "advanced_enhance"] as const;
export type PaidAction = (typeof PAID_ACTIONS)[number];

const LEDGER_SIZE = 20;

/** GET /api/cases/:caseId/points — the balance, the costs of the case and the last 20 entries of the ledger */
export async function getPoints(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);
  const [progress, entries] = await Promise.all([
    prisma.case_progress.findUniqueOrThrow({
      where: { progress_id: s.progressId },
      select: {
        points_remaining: true,
        cases: {
          select: {
            initial_points: true, cost_start_interview: true, cost_confront: true,
            cost_visual_comparison: true, cost_advanced_enhance: true,
          },
        },
      },
    }),
    prisma.progress_activity.findMany({
      where: { progress_id: s.progressId },
      select: { activity_id: true, action_type: true, points_delta: true, points_after: true, description: true, created_at: true },
      orderBy: [{ created_at: "desc" }, { activity_id: "desc" }],
      take: LEDGER_SIZE,
    }),
  ]);
  const c = progress.cases;
  return {
    points_remaining: progress.points_remaining,
    initial_points: c.initial_points,
    costs: {
      start_interview: c.cost_start_interview,
      confront: c.cost_confront,
      visual_comparison: c.cost_visual_comparison,
      advanced_enhance: c.cost_advanced_enhance,
    },
    activity: entries.map((e) => ({
      activity_id: e.activity_id.toString(),
      action: e.action_type,
      points_delta: e.points_delta,
      points_after: e.points_after,
      description: e.description,
      at: e.created_at.toISOString(),
    })),
  };
}

/**
 * Spends the cost of a paid action for this player, once per idempotency key.
 * Returns the balance after the charge (or after the first charge with this key).
 *   402 NOT_ENOUGH_POINTS    the balance is lower than the cost (nothing is written)
 *   409 IDEMPOTENCY_CONFLICT the key was already used for another action
 * For the endpoints of Step 3 (interviews, confront). Mayar's enhance calls qd_spend_points itself.
 */
export async function spend(s: PlayerScope, action: PaidAction, key: string, description?: string): Promise<number> {
  if (typeof s?.progressId !== "bigint") throw new Error("points: progressId is not a bigint");
  if (!PAID_ACTIONS.includes(action)) throw new Error(`points: ${action} is not a paid action`);
  if (!key || key.length > 100) throw new Error("points: an idempotency key of 1 to 100 characters is required");
  try {
    const rows = await prisma.$queryRaw<{ points_after: number }[]>`
      SELECT qd_spend_points(${s.progressId}, ${action}, ${key}, ${description?.slice(0, 255) ?? null})::int AS points_after`;
    return rows[0].points_after;
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("not enough points"))
      throw new HttpError(402, "You don't have enough investigation points for this action", "NOT_ENOUGH_POINTS");
    if (message.includes("was already used for"))
      throw new HttpError(409, "This request was already used for another action", "IDEMPOTENCY_CONFLICT");
    throw err;
  }
}
