import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { env } from "../config/env.js";
import { EXTRACTION_VERSION } from "../importer/extract.js";
import { extractionSchema, type Extraction } from "../importer/schema.js";
import { canonicalJson } from "../utils/canonical.js";
import { HttpError } from "../utils/HttpError.js";

/* =====================================================================
   The signed original of an import.

   The server keeps nothing between "preview" and "commit", so preview gives the admin what the reader made,
   signed. validate and commit take it back and compare the edited case with it: that is how the server knows
   what the Word file said, without trusting the client.

     signature = HMAC-SHA256(key, "qadiya-import-original-v1\n" + canonicalJson({ extraction, meta }))
     key       = HKDF-SHA256(FILE_URL_SECRET, info "qadiya/import-original/v1")
                 a key of its own: a signed file link is never a signature here, nor the other way round
                 (development without FILE_URL_SECRET: a random key made when the process starts, so a restart
                 only means reading the Word file again; production does not start without the secret)

   Missing, changed, expired, of another admin or of another version of the reader → refused. No fallback.
   The signature only says "this is what the reader made": every check of the case is still done.
   ===================================================================== */

const CONTEXT = "qadiya-import-original-v1";
export const ORIGINAL_TTL_SECONDS = 12 * 60 * 60;

const metaSchema = z.strictObject({
  extraction_version: z.string(),
  admin: z.string(),                               // user_id
  issued_at: z.number().int(),                     // unix seconds
  expires_at: z.number().int(),
});
export type OriginalMeta = z.infer<typeof metaSchema>;
export interface SignedOriginal { extraction: Extraction; meta: OriginalMeta; signature: string }

let key: Buffer | null = null;
function signingKey(): Buffer {
  if (key) return key;
  const secret = env.FILE_URL_SECRET;
  if (!secret && env.NODE_ENV === "production") throw new Error("FILE_URL_SECRET is not set: an import cannot be signed");
  key = secret ? Buffer.from(hkdfSync("sha256", secret, "", "qadiya/import-original/v1", 32)) : randomBytes(32);
  return key;
}
const hmac = (extraction: unknown, meta: OriginalMeta) =>
  createHmac("sha256", signingKey()).update(`${CONTEXT}\n${canonicalJson({ extraction, meta })}`).digest();

export function signOriginal(extraction: Extraction, adminId: bigint, nowMs = Date.now()): SignedOriginal {
  const issued_at = Math.floor(nowMs / 1000);
  const meta: OriginalMeta = { extraction_version: EXTRACTION_VERSION, admin: String(adminId), issued_at, expires_at: issued_at + ORIGINAL_TTL_SECONDS };
  return { extraction, meta, signature: hmac(extraction, meta).toString("base64url") };
}

/** The extraction exactly as the reader made it, or a refusal. */
export function verifyOriginal(sent: unknown, adminId: bigint, nowMs = Date.now()): Extraction {
  const no = (status: number, code: string, message: string) => new HttpError(status, message, code);
  if (sent === undefined || sent === null)
    throw no(422, "ORIGINAL_REQUIRED", "The signed original of the Word file is missing. Read the Word file again.");
  const invalid = () => no(422, "ORIGINAL_INVALID", "The original of the Word file was changed or is not signed by this server. Read the Word file again.");

  const o = sent as { extraction?: unknown; meta?: unknown; signature?: unknown };
  const meta = metaSchema.safeParse(o.meta);
  if (!meta.success || typeof o.signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(o.signature)) throw invalid();
  let expected: Buffer;
  try { expected = hmac(o.extraction, meta.data); } catch (err) {
    if (err instanceof TypeError) throw invalid();                  // not JSON, or nested too deep
    throw err;
  }
  const given = Buffer.from(o.signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();

  // signed by this server: now, is it for this admin, still valid, and of this reader?
  if (meta.data.admin !== String(adminId)) throw no(403, "ORIGINAL_OTHER_ADMIN", "This Word file was read by another admin. Read it again from your own account.");
  const now = Math.floor(nowMs / 1000);
  if (meta.data.expires_at <= now || meta.data.issued_at > now + 300) throw no(422, "ORIGINAL_EXPIRED", "This review has expired. Read the same Word file again to continue.");
  if (meta.data.extraction_version !== EXTRACTION_VERSION) throw no(422, "ORIGINAL_OUTDATED", "The Word reader was updated after this review started. Read the Word file again.");
  const parsed = extractionSchema.safeParse(o.extraction);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
