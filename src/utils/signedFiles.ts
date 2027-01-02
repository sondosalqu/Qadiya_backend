import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../config/env.js";

/* =====================================================================
   Signed links to sensitive files.

   A file is sensitive when an <img> must not open it by its link alone: a Part B item,
   an exhibit inside a device, a player's own crop (see middleware/protectedFiles.ts).
   The API adds ?exp=…&sig=… to every file link it sends, AFTER it checked that the player
   may see the item. The middleware lets a sensitive file through only with a valid signature.

     sig = HMAC-SHA256(FILE_URL_SECRET, "qadiya-file-v1\n" + key + "\n" + exp)   (base64url)

   key  = the file's path inside the uploads folder, normalised and in lower case
          (/media/x.jpg and /uploads/x.jpg are the same file, so one signature serves both)
   exp  = unix seconds; a link works FILE_LINK_TTL_SECONDS after it was sent

   FILE_URL_SECRET empty → signing is off: links are returned as they are (the middleware
   is not mounted then, see app.ts). Its strength is checked in config/env.ts.
   ===================================================================== */

export const FILE_LINK_TTL_SECONDS = 6 * 60 * 60;
const CLOCK_SKEW_SECONDS = 5 * 60;
const VERSION = "qadiya-file-v1";
const PREFIXES = ["/media/", "/uploads/"] as const;

export function fileSigningEnabled(): boolean {
  return !!env.FILE_URL_SECRET;
}

function secret(): string {
  const s = env.FILE_URL_SECRET;
  if (!s) throw new Error("FILE_URL_SECRET is not set: file links cannot be signed");
  return s;
}

/**
 * The canonical key of a requested or stored file path, or null when the path is not a plain
 * file inside the uploads folder. Fails closed on anything unusual:
 *   bad %-encoding, %-sequences left after decoding (double encoding), NUL, backslash, ":"
 *   (drive letters, Windows alternate streams), empty / "." / ".." segments, dotfiles,
 *   segments ending in "." or " " (Windows ignores those, so "x.jpg." would open x.jpg).
 * Lower case, because the Windows disk is case-insensitive: X.JPG opens x.jpg.
 */
export function normalizeFileKey(rawPath: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (/[%\0\\:]/.test(p)) return null;
  p = p.replace(/^\/+/, "");
  if (!p || p.length > 300) return null;
  const parts = p.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.startsWith(".")) return null;
    if (/[. ]$/.test(part)) return null;
  }
  return parts.join("/").toLowerCase();
}

function hmac(key: string, exp: number): Buffer {
  return createHmac("sha256", secret()).update(`${VERSION}\n${key}\n${exp}`).digest();
}

/** exp and sig for a canonical key (from normalizeFileKey). */
export function signFileKey(key: string, nowMs = Date.now()): { exp: number; sig: string } {
  const exp = Math.floor(nowMs / 1000) + FILE_LINK_TTL_SECONDS;
  return { exp, sig: hmac(key, exp).toString("base64url") };
}

/** True only for a well-formed, unexpired signature of exactly this key. */
export function verifyFileSignature(key: string, exp: unknown, sig: unknown, nowMs = Date.now()): boolean {
  if (!fileSigningEnabled()) return false;
  if (typeof exp !== "string" || typeof sig !== "string") return false;      // ?exp=1&exp=2 → array → refused
  if (!/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  const e = Number(exp);
  const now = Math.floor(nowMs / 1000);
  if (e < now) return false;                                               // expired
  if (e > now + FILE_LINK_TTL_SECONDS + CLOCK_SKEW_SECONDS) return false;  // made up, too far ahead
  const expected = hmac(key, e);
  const given = Buffer.from(sig, "base64url");
  // 43 base64url characters carry 258 bits for 256: the last character has 2 unused bits, which the
  // decoder ignores, so 4 spellings decode to the same bytes. Accept only the canonical one, the only
  // one signFileKey ever produces (no secret is involved in this comparison).
  if (given.toString("base64url") !== sig) return false;
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Adds the signature to a file link the API is about to send:
 *   "/media/x.jpg" | "<PUBLIC_BASE_URL>/uploads/x.jpg" → same link + ?exp=…&sig=…
 * Anything else (an external https link, null) is returned unchanged, and so is every link
 * while signing is off. Call it only after checking that the player may see the item.
 */
export function signFileLink(link: string | null | undefined, nowMs = Date.now()): string | null {
  if (!link) return null;
  if (!fileSigningEnabled()) return link;

  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const local = link.startsWith(`${base}/`) ? link.slice(base.length) : link;
  if (local.includes("?")) return link;                                   // already has a query: leave it
  const prefix = PREFIXES.find((p) => local.startsWith(p));
  if (!prefix) return link;                                                // external / not a file of ours

  const key = normalizeFileKey(local.slice(prefix.length));
  if (!key) return link;
  const { exp, sig } = signFileKey(key, nowMs);
  return `${link}?exp=${exp}&sig=${sig}`;
}
