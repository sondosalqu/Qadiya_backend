import { digestOf } from "../utils/canonical.js";
import { HttpError } from "../utils/HttpError.js";

/* =====================================================================
   Two admins on one draft: nobody saves over a change they have not seen.

   Every part of a draft that is saved on its own has a version: a digest of what the database holds for it
   (raw values, never the labels made for the page). A read sends the version with the part, from the same
   snapshot. A save sends it back in If-Match, and checkVersion compares it inside withDraftCase: after the
   case row is locked and in the transaction that writes, so nothing can change between the two.

     no If-Match            428 VERSION_REQUIRED
     not a version of ours  400 INVALID_VERSION   ("*", weak tags and lists too: they would skip the check)
     another version        409 DRAFT_CHANGED     with `current`: what is saved now, and its version

   withDraftCase comes first, so a case that is not a draft is 409 NOT_A_DRAFT whatever version is sent.
   ===================================================================== */

export const DRAFT_CHANGED = "DRAFT_CHANGED";

/** `part` names what the digest is of and its format ("points:v1"): change the number when the fields change. */
export const versionOf = (part: string, raw: Record<string, unknown>) => digestOf([part, raw]);

/** the version in an If-Match header: 64 hex characters, with the quotes of an ETag or without them */
export function readIfMatch(header: string | undefined): string {
  const sent = header?.trim();
  if (!sent) throw new HttpError(428, "Send the version you are changing (If-Match)", "VERSION_REQUIRED");
  const m = /^(?:"([0-9a-f]{64})"|([0-9a-f]{64}))$/.exec(sent);
  if (!m) throw new HttpError(400, "If-Match is not a version of this part", "INVALID_VERSION");
  return m[1] ?? m[2];
}

/** Call it inside withDraftCase, with `now` read by the same tx. `current` goes to the admin with the refusal. */
export async function checkVersion(
  ifMatch: string | undefined, now: string, what: string, current: () => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<void> {
  if (readIfMatch(ifMatch) !== now)
    throw new HttpError(409, `${what} changed since you opened it. Nothing was saved.`, DRAFT_CHANGED, { current: await current() });
}
