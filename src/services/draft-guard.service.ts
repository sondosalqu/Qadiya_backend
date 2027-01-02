import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../utils/HttpError.js";

/* =====================================================================
   Draft Only: the content of a case and the rules of its game change only while it is a draft.

   Every admin write to a case runs in withDraftCase: one transaction that first locks the
   case row (SELECT ... FOR UPDATE) and checks it is a draft, then writes. Publish and delete
   take the same lock, so a write and a publish of the same case never overlap:
     - the write came first  → the publish waits, then checks the case with the write in it;
     - the publish came first → the write waits, then reads "published" and gets 409.
   Migration v4.9 enforces the same in the database (for writes that do not come through here).
   ===================================================================== */

export type Tx = Prisma.TransactionClient;

export const NOT_A_DRAFT = "NOT_A_DRAFT";
const LOCK_WAIT = "10s";                 // another admin action on the same case: wait at most this long

/** Locks the case row for the rest of the transaction; 404 if it does not exist, 409 if it is not a draft. */
export async function assertDraftCase(tx: Tx, caseId: bigint, what = "The case"): Promise<void> {
  const rows = await tx.$queryRaw<{ publish_status: string }[]>`
    SELECT publish_status FROM cases WHERE case_id = ${caseId} FOR UPDATE`;
  if (!rows.length) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  if (rows[0].publish_status !== "draft")
    throw new HttpError(409, `${what} can only be changed while the case is a draft`, NOT_A_DRAFT);
}

/** Runs fn in one transaction after assertDraftCase. Any error rolls back everything fn wrote. */
export async function withDraftCase<T>(caseId: bigint, fn: (tx: Tx) => Promise<T>, what?: string): Promise<T> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
      await assertDraftCase(tx, caseId, what);
      // "last saved" in the list of the drafts (before fn: a published case cannot be updated any more)
      await tx.$executeRaw`UPDATE cases SET updated_at = now() WHERE case_id = ${caseId}`;
      return fn(tx);
    }, { maxWait: 10_000, timeout: 30_000 });
  } catch (err) {
    if (/lock timeout/i.test(dbErrorText(err)))
      throw new HttpError(409, "Another change to this case is in progress, try again", "CASE_BUSY");
    throw err;
  }
}

/** All the text of a database error (Prisma and the pg adapter wrap it differently). */
export function dbErrorText(err: unknown): string {
  const parts: string[] = [];
  let e: unknown = err;
  for (let i = 0; e && i < 4; i++) {
    const x = e as { message?: unknown; meta?: unknown; cause?: unknown };
    if (typeof x.message === "string") parts.push(x.message);
    if (x.meta) parts.push(JSON.stringify(x.meta));
    e = x.cause;
  }
  return parts.join(" | ");
}

/** The database refused a write to a case that is not a draft (migration v4.9). */
export function isNotADraftError(err: unknown): boolean {
  return dbErrorText(err).includes("[QD_NOT_A_DRAFT]");
}
