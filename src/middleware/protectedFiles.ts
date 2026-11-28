import path from "node:path";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { fileSigningEnabled, normalizeFileKey, verifyFileSignature } from "../utils/signedFiles.js";

/* =====================================================================
   Guards /media and /uploads (both serve the uploads folder) BEFORE express.static.

   A file is PUBLIC only when the database knows it and every row that points to it is public:
     cases.cover_image_url                                   always public
     crime_scenes.image_url, persons.photo_url,
     social_posts.image_url                                  public unless is_hidden_initially
     evidence_items.file_url / thumbnail_url                 public only for a police exhibit that is
                                                             not hidden and not inside a device
                                                             (container_clue_id, or the older
                                                             collected_location = DEV-/DOC-/BOOK-/CCTV-…)
     findings.crop_url, image_regions.enhanced_image_url
     / crop_url, lab_comparisons.a_crop_url / b_crop_url     never public (a player's own work,
                                                             or a region's answer)
   One sensitive row is enough to make the file sensitive (the same file can be pointed to
   from several rows, e.g. an exhibit and a player's finding copied from it).
   A file the database does not know is treated as sensitive.

   A sensitive file is served only with a valid signature (utils/signedFiles.ts).
   Anything else — a bad path, a database error, a missing or wrong signature — is 404,
   the same answer as a file that does not exist, so nothing tells what exists.

   Mounted by createApp({ protectFiles: true }) only, until every place that sends file links
   signs them (see docs/TODO.md).
   ===================================================================== */

const CACHE_MS = 30_000;
const CACHE_MAX = 2_000;
const cache = new Map<string, { isPublic: boolean; at: number }>();

/** Forget cached decisions (tests, or after a file changes owner). */
export function clearFileAccessCache(): void {
  cache.clear();
}

/** Whether a file (canonical key) may be served without a signature. Throws on database errors. */
export async function isPublicFile(key: string): Promise<boolean> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.isPublic;

  // the stored forms: "x.jpg", "/uploads/x.jpg", "uploads/x.jpg", "/media/x.jpg", "http://host/uploads/x.jpg"
  const rows = await prisma.$queryRaw<{ refs: number; sensitive: boolean }[]>`
    WITH refs(sensitive, u) AS (
      SELECT FALSE, cover_image_url FROM cases WHERE cover_image_url IS NOT NULL
      UNION ALL SELECT is_hidden_initially, image_url FROM crime_scenes WHERE image_url IS NOT NULL
      UNION ALL SELECT is_hidden_initially, photo_url FROM persons WHERE photo_url IS NOT NULL
      UNION ALL SELECT is_hidden_initially, image_url FROM social_posts WHERE image_url IS NOT NULL
      UNION ALL SELECT (is_hidden_initially OR origin_type <> 'police' OR container_clue_id IS NOT NULL
                        OR COALESCE(collected_location, '') ~ '^(DEV|DOC|BOOK|CCTV|TV|CAM)-'), file_url
                  FROM evidence_items WHERE file_url IS NOT NULL
      UNION ALL SELECT (is_hidden_initially OR origin_type <> 'police' OR container_clue_id IS NOT NULL
                        OR COALESCE(collected_location, '') ~ '^(DEV|DOC|BOOK|CCTV|TV|CAM)-'), thumbnail_url
                  FROM evidence_items WHERE thumbnail_url IS NOT NULL
      UNION ALL SELECT TRUE, crop_url FROM findings WHERE crop_url IS NOT NULL
      UNION ALL SELECT TRUE, enhanced_image_url FROM image_regions WHERE enhanced_image_url IS NOT NULL
      UNION ALL SELECT TRUE, crop_url FROM image_regions WHERE crop_url IS NOT NULL
      UNION ALL SELECT TRUE, a_crop_url FROM lab_comparisons WHERE a_crop_url IS NOT NULL
      UNION ALL SELECT TRUE, b_crop_url FROM lab_comparisons WHERE b_crop_url IS NOT NULL
    )
    SELECT count(*)::int AS refs, COALESCE(bool_or(sensitive), TRUE) AS sensitive
      FROM refs
     WHERE lower(regexp_replace(u, '^(https?://[^/]+/uploads/|/?uploads/|/?media/|/)', '', 'i')) = ${key}`;

  const r = rows[0];
  const isPublic = !!r && r.refs > 0 && r.sensitive === false;
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { isPublic, at: Date.now() });
  return isPublic;
}

function notFound(res: Response) {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
}

/** root: the folder express.static serves, to refuse anything that would leave it. */
export function protectedFiles(root: string): RequestHandler {
  if (!fileSigningEnabled()) throw new Error("protectedFiles needs FILE_URL_SECRET (signed links)");
  const base = path.resolve(root);

  return async (req: Request, res: Response, next: NextFunction) => {
    // express.static answers GET/HEAD only; anything else falls through to the 404 handler anyway
    if (req.method !== "GET" && req.method !== "HEAD") return next();

    const key = normalizeFileKey(req.path);
    if (!key) return notFound(res);
    const full = path.resolve(base, key);
    if (!full.startsWith(base + path.sep)) return notFound(res);

    let isPublic: boolean;
    try {
      isPublic = await isPublicFile(key);
    } catch {
      return notFound(res);                                  // fail closed
    }
    if (isPublic) return next();

    if (!verifyFileSignature(key, req.query.exp, req.query.sig)) return notFound(res);
    // a signed link must not be kept by shared caches (app.ts) or leak through the Referer header
    res.locals.signedFile = true;
    res.setHeader("Referrer-Policy", "no-referrer");
    return next();
  };
}
