import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";

/* =====================================================================
   What a player is allowed to see of a case.

   A Part B item (is_hidden_initially = true) is visible to a player only after
   an unlock rule that targets it fired for THIS player: a row in progress_unlocks
   with this player's progress_id, of a rule of THIS case.

   The check is a Prisma `where`, so a hidden row is never read from the database:
   nothing later can send it by mistake.

   Every table has its own function, because the relation to unlock_rules is not
   named the same everywhere. persons has two relations to unlock_rules:
     unlock_rules_unlock_rules_unlock_person_idTopersons  → the rule REVEALS the person   ← this one
     unlock_rules_unlock_rules_trigger_person_idTopersons → the person is CONFRONTED by the rule
   Using the second one would show a hidden person once the player confronts them.
   ===================================================================== */

/** The player and the case every check is about. Only requirePlayerProgress makes one. */
export interface PlayerScope {
  readonly userId: bigint;
  readonly caseId: bigint;
  readonly progressId: bigint;
}

// Prisma drops a filter whose value is undefined: `{ progress_id: undefined }` would match the unlocks
// of EVERY player. So an id that is not a bigint stops everything here.
function assertId(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== "bigint") throw new Error(`player access: ${name} is not a bigint (${String(value)})`);
}

function assertScope(s: PlayerScope) {
  assertId("userId", s?.userId);
  assertId("caseId", s?.caseId);
  assertId("progressId", s?.progressId);
}

/**
 * The player's progress on a published case.
 *  404 CASE_NOT_FOUND    the case does not exist or is not published
 *  403 CASE_NOT_STARTED  the player did not open the case (no case_progress, or only an admin preview)
 */
export async function requirePlayerProgress(userId: bigint, caseId: bigint): Promise<PlayerScope> {
  assertId("userId", userId);
  assertId("caseId", caseId);

  const found = await prisma.cases.findFirst({
    where: { case_id: caseId, publish_status: "published" },
    select: { case_id: true },
  });
  if (!found) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");

  const progress = await prisma.case_progress.findUnique({
    where: { case_id_user_id: { case_id: caseId, user_id: userId } },
    select: { progress_id: true, case_id: true, user_id: true, is_admin_preview: true },
  });
  if (!progress || progress.is_admin_preview)
    throw new HttpError(403, "Open this case before reading its file", "CASE_NOT_STARTED");

  // the unique key above already means this; checked again because every unlock check relies on it
  if (progress.case_id !== caseId || progress.user_id !== userId) throw new Error("player access: progress of another case or player");

  return Object.freeze({ userId, caseId, progressId: progress.progress_id });
}

// A rule of this case that fired for this player.
function firedFor(s: PlayerScope): Prisma.unlock_rulesWhereInput {
  assertScope(s);
  return { case_id: s.caseId, progress_unlocks: { some: { progress_id: s.progressId } } };
}

/* ---- one function per table: shown from the start, or revealed for this player ---- */

export function visiblePersons(s: PlayerScope): Prisma.personsWhereInput {
  return {
    case_id: s.caseId,
    OR: [{ is_hidden_initially: false }, { unlock_rules_unlock_rules_unlock_person_idTopersons: { some: firedFor(s) } }],
  };
}

export function visibleStatements(s: PlayerScope): Prisma.statementsWhereInput {
  return { case_id: s.caseId, OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }] };
}

export function visibleReports(s: PlayerScope): Prisma.police_reportsWhereInput {
  return { case_id: s.caseId, OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }] };
}

export function visibleObservations(s: PlayerScope): Prisma.police_observationsWhereInput {
  return { case_id: s.caseId, OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }] };
}

export function visiblePosts(s: PlayerScope): Prisma.social_postsWhereInput {
  return { case_id: s.caseId, OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }] };
}

export function visibleConnections(s: PlayerScope): Prisma.person_connectionsWhereInput {
  return { case_id: s.caseId, OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }] };
}

/** Police evidence only: a player's own findings are not police material. */
export function visibleEvidence(s: PlayerScope): Prisma.evidence_itemsWhereInput {
  return {
    case_id: s.caseId,
    origin_type: "police",
    OR: [{ is_hidden_initially: false }, { unlock_rules: { some: firedFor(s) } }],
  };
}
