import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { toPublicUrl } from "./storage.service.js";


export async function listMyCases(userId: bigint) {
  const rows = await prisma.$queryRaw<{ cover_image_url: string | null }[]>`
    SELECT c.case_id, c.case_number, c.title, c.short_description,
           c.priority, c.incident_location, c.incident_at, c.cover_image_url,
           p.progress_id,
           COALESCE(p.status, 'not_started')            AS status,
           COALESCE(p.points_remaining, c.initial_points) AS points_remaining,
           p.started_at, p.last_activity_at, p.completed_at
      FROM cases c
      LEFT JOIN case_progress p
             ON p.case_id = c.case_id
            AND p.user_id = ${userId}
            AND p.is_admin_preview = FALSE
     WHERE c.publish_status = 'published'
     ORDER BY
       CASE WHEN p.status = 'in_progress' THEN 1
            WHEN p.status = 'submitted'   THEN 3
            ELSE 2 END,
       COALESCE(p.last_activity_at, c.created_at) DESC
  `;
  return rows.map((r) => ({ ...r, cover_image_url: toPublicUrl(r.cover_image_url) }));
}


export async function openCase(userId: bigint, caseId: bigint) {

    const found = await prisma.cases.findFirst({
    where: { case_id: caseId, publish_status: "published" },
    select: { case_id: true },
  });
  if (!found) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");

  const rows = await prisma.$queryRaw<
    { progress_id: bigint; status: string; points_remaining: number; started_at: Date }[]
  >`
    INSERT INTO case_progress (case_id, user_id, status, started_at, last_activity_at)
    VALUES (${caseId}, ${userId}, 'in_progress', now(), now())
    ON CONFLICT (case_id, user_id) DO UPDATE SET
      status = CASE WHEN case_progress.status = 'assigned'
                    THEN 'in_progress' ELSE case_progress.status END,
      started_at       = COALESCE(case_progress.started_at, now()),
      last_activity_at = now()
    RETURNING progress_id, status, points_remaining, started_at
  `;
  return rows[0];
}