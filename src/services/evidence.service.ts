import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { fileUrl } from "./case-file.service.js";
import { requirePlayerProgress, visibleEvidence, visiblePersons, type PlayerScope } from "./player-access.service.js";

/* =====================================================================
   The Evidence page of a player (read only): police materials and the player's own findings.

   Police materials: visible to this player (Part B only after its unlock rule fired for him),
   and NOT inside a device / document / book. Those are opened from the scene (inspect), and
   until the "opened device" record exists (Maiar's files, docs/TODO.md) nothing here can tell
   whether the player opened it, so they are never listed here.

   Findings: evidence_items with origin 'investigator' of THIS player's progress only.

   Never sent: clue_id, matched_region_id (they tell which finding is part of the solution),
   personality / solution fields, and an associated person who is still hidden.
   ===================================================================== */

// container codes (case-import: DEV-/DOC-/BOOK-/CCTV-, TV-/CAM- reserved)
const CONTAINER_PREFIXES = ["DEV-", "DOC-", "BOOK-", "CCTV-", "TV-", "CAM-"];

/** police exhibits outside every device: no container clue, and no older container code in collected_location */
export function notInsideADevice(): Prisma.evidence_itemsWhereInput {
  return {
    container_clue_id: null,
    // a NULL collected_location must stay in: NOT(startsWith) alone would drop it (NULL → unknown)
    OR: [
      { collected_location: null },
      { NOT: { OR: CONTAINER_PREFIXES.map((p) => ({ collected_location: { startsWith: p } })) } },
    ],
  };
}

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const id = (v: bigint) => v.toString();
const num = (v: Prisma.Decimal | null) => (v === null ? null : v.toNumber());

async function visiblePersonIds(s: PlayerScope, ids: bigint[]): Promise<Set<string>> {
  const unique = [...new Set(ids.map(String))].map(BigInt);
  if (unique.length === 0) return new Set();
  const rows = await prisma.persons.findMany({
    where: { AND: [visiblePersons(s), { person_id: { in: unique } }] },
    select: { person_id: true },
  });
  return new Set(rows.map((r) => id(r.person_id)));
}

/** GET /api/cases/:caseId/evidence */
export async function listEvidence(userId: bigint, caseId: bigint) {
  const s = await requirePlayerProgress(userId, caseId);

  const [police, own] = await Promise.all([
    prisma.evidence_items.findMany({
      where: { AND: [visibleEvidence(s), notInsideADevice()] },
      select: {
        evidence_id: true, code: true, title: true, description: true, media_type: true, source: true,
        status: true, file_url: true, thumbnail_url: true, collected_at: true, collected_location: true,
        associated_person_id: true,
      },
      orderBy: [{ display_order: "asc" }, { evidence_id: "asc" }],
    }),
    prisma.evidence_items.findMany({
      where: { case_id: s.caseId, origin_type: "investigator", progress_id: s.progressId },
      select: {
        evidence_id: true, title: true, description: true, media_type: true, source: true,
        file_url: true, thumbnail_url: true, created_at: true, associated_person_id: true,
        findings_findings_evidence_id_progress_idToevidence_items: {
          select: {
            display_code: true, created_via: true, crop_url: true, ocr_text: true,
            sel_x: true, sel_y: true, sel_w: true, sel_h: true,
            src_scene_id: true, src_evidence_id: true, src_post_id: true, src_comparison_id: true,
          },
        },
      },
      orderBy: { evidence_id: "asc" },
    }),
  ]);

  const shown = await visiblePersonIds(s, [...police, ...own].map((e) => e.associated_person_id).filter((v): v is bigint => v !== null));
  const person = (v: bigint | null) => (v !== null && shown.has(id(v)) ? id(v) : null);

  return {
    police: police.map((e) => ({
      evidence_id: id(e.evidence_id),
      code: e.code,
      title: e.title,
      description: e.description,
      media_type: e.media_type,
      source: e.source,
      status: e.status,
      file_url: fileUrl(e.file_url),
      thumbnail_url: fileUrl(e.thumbnail_url),
      collected_at: iso(e.collected_at),
      collected_location: e.collected_location,
      associated_person_id: person(e.associated_person_id),
    })),
    findings: own.map((e) => {
      const f = e.findings_findings_evidence_id_progress_idToevidence_items;
      const sel = f && f.sel_x !== null
        ? { x: num(f.sel_x), y: num(f.sel_y), w: num(f.sel_w), h: num(f.sel_h) }
        : null;
      return {
        evidence_id: id(e.evidence_id),
        display_code: f?.display_code ?? null,
        created_via: f?.created_via ?? null,
        title: e.title,
        description: e.description,
        media_type: e.media_type,
        source: e.source,
        file_url: fileUrl(e.file_url),
        thumbnail_url: fileUrl(e.thumbnail_url),
        crop_url: fileUrl(f?.crop_url),
        ocr_text: f?.ocr_text ?? null,
        selection: sel,
        from: f
          ? {
              scene_id: f.src_scene_id === null ? null : id(f.src_scene_id),
              evidence_id: f.src_evidence_id === null ? null : id(f.src_evidence_id),
              post_id: f.src_post_id === null ? null : id(f.src_post_id),
              comparison_id: f.src_comparison_id === null ? null : id(f.src_comparison_id),
            }
          : null,
        created_at: iso(e.created_at),
        associated_person_id: person(e.associated_person_id),
      };
    }),
  };
}
