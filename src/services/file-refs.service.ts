import { prisma } from "../lib/prisma.js";
import { keyOf, removeUrls } from "./storage.service.js";

/* A stored file is removed only when no row points to it any more.
   Used after an admin change was committed (a replaced or removed image, a deleted draft):
   a file another row still uses (a copy of the link, a player's finding, a seed that shares
   one image) stays. Every URL column of the schema is listed here; a new one must be added. */

/** the keys (of the given links) that some row still references */
async function referencedKeys(keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    WITH refs(u) AS (
                SELECT cover_image_url    FROM cases           WHERE cover_image_url    IS NOT NULL
      UNION ALL SELECT image_url          FROM crime_scenes    WHERE image_url          IS NOT NULL
      UNION ALL SELECT photo_url          FROM persons         WHERE photo_url          IS NOT NULL
      UNION ALL SELECT image_url          FROM social_posts    WHERE image_url          IS NOT NULL
      UNION ALL SELECT file_url           FROM evidence_items  WHERE file_url           IS NOT NULL
      UNION ALL SELECT thumbnail_url      FROM evidence_items  WHERE thumbnail_url      IS NOT NULL
      UNION ALL SELECT crop_url           FROM findings        WHERE crop_url           IS NOT NULL
      UNION ALL SELECT enhanced_image_url FROM image_regions   WHERE enhanced_image_url IS NOT NULL
      UNION ALL SELECT crop_url           FROM image_regions   WHERE crop_url           IS NOT NULL
      UNION ALL SELECT a_crop_url         FROM lab_comparisons WHERE a_crop_url         IS NOT NULL
      UNION ALL SELECT b_crop_url         FROM lab_comparisons WHERE b_crop_url         IS NOT NULL
    )
    SELECT DISTINCT k AS key
      FROM refs, unnest(${keys}::text[]) AS k
     WHERE lower(regexp_replace(u, '^(https?://[^/]+/uploads/|/?uploads/|/?media/|/)', '', 'i')) = lower(k)`;
  return new Set(rows.map((r) => r.key));
}

/** Removes the stored files of these links that nothing references any more. Never throws:
    a file that could not be removed is only logged (an orphan is harmless, a lost file is not). */
export async function removeUnreferenced(urls: (string | null | undefined)[]): Promise<void> {
  const links = [...new Set(urls.filter((u): u is string => !!u && !!keyOf(u)))];
  if (!links.length) return;
  try {
    const used = await referencedKeys(links.map((u) => keyOf(u)!));
    await removeUrls(links.filter((u) => !used.has(keyOf(u)!)));
  } catch (err) {
    console.error("could not remove replaced files", err);
  }
}
