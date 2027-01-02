# Step 3.3 (Draft Only): what touches Mayar's files

Nothing of Mayar's code was changed. This is the proposal to agree on with her.

## What already holds without any change of hers

Migration v4.9 refuses, in the database, every write to a case that is not a draft. That covers
`image_regions`, and so her regions editor too. The API answers that refusal with
`409 NOT_A_DRAFT` (`src/middleware/errorHandler.ts`), not 500:

- `PUT /api/admin/analysis/scenes/:sceneId/regions` on a published case → 409, nothing changes
  (tested in `tests/api/draft-guard.test.ts`).
- `PUT /api/admin/analysis/evidence/:evidenceId/regions` → the same.
- On a draft, both work as before (tested).
- Her player paths are not affected: scene, finding, lock and enhance write only progress
  tables, plus `evidence_items` rows with `origin_type = 'investigator'`, which stay allowed.
- `GET .../evidence/:id/lines` and `POST .../evidence/:id/frame` only read, so they are not affected.

## Proposed change 1: `src/services/admin-regions.service.ts` → `saveRegions`

Today it reads the clues and the existing regions outside any transaction, then writes with
`prisma.$transaction([...])`, the array form. It never checks that the case is a draft, so
the database does it.

The proposal: the same logic in `withDraftCase`, our shared helper. It opens one transaction,
locks the case row (`FOR UPDATE`) and checks that the case is a draft. All the reads and writes
then go through `tx`. That gives a clear 409 before any work is done, and a regions save and a
publish can never overlap.

```ts
import { withDraftCase } from "./draft-guard.service.js";

export async function saveRegions(target: Target, input: RegionInput[]) {
  const { caseId, where } = await loadTarget(target);          // 404 as today: only to find the case

  if (target.kind === "scene" && input.some((r) => r.region_type === "text")) {
    throw new HttpError(422, "Text regions belong on files, not on the scene", "TEXT_ON_SCENE");
  }

  return withDraftCase(caseId, async (tx) => {                 // the case lock, then 409 if not a draft
    const clueIds = [...new Set(input.flatMap((r) => (r.clue_id ? [r.clue_id] : [])))];
    const clues = await tx.clues.findMany({ where: { case_id: caseId, clue_id: { in: clueIds } }, select: { clue_id: true, code: true } });
    // ... the same checks as today (CLUE_NOT_IN_CASE, CONTAINER_NOT_AREA, TEXT_WITHOUT_VALUE) ...

    const existing = await tx.image_regions.findMany({ where, select: { region_id: true } });
    // ... the same REGION_NOT_HERE check and data(r) as today ...

    await tx.image_regions.deleteMany({ where: { ...where, region_id: { in: [...existingIds].filter((id) => !keep.has(id)) } } });
    for (const r of input.filter((r) => r.region_id))
      await tx.image_regions.update({ where: { region_id: r.region_id! }, data: data(r) });
    for (const r of input.filter((r) => !r.region_id))
      await tx.image_regions.create({ data: { case_id: caseId, scene_id: target.kind === "scene" ? target.id : null,
                                              evidence_id: target.kind === "evidence" ? target.id : null, ...data(r) } });

    const saved = await tx.image_regions.findMany({ where, select: regionSelect, orderBy: { region_id: "asc" } });
    return { regions: saved.map(toDto) };
  }, "Regions");
}
```

## Proposed change 2 (optional): `caseRegions`

Add `editable: publish_status === "draft"` to the response, so that her admin regions screen
shows a published case read-only instead of failing on save.

## `database/migrate_urls_to_keys.sql`

After v4.9 this script can no longer rewrite the links of a published case. Nothing was run or
switched off. To agree with her:

- Has it already been run on the shared database?
- If not, it should run there before v4.9.
- If it must run again later on published cases, it should run on purpose, in one transaction
  in which the table owner explicitly disables and re-enables the draft-only triggers. That
  needs both of you to agree first.

## Seeds (`database/seed_test_*.sql`)

They add rows to `TEST-USB-01`, which is a draft on the test branch, so they still work. Once
that case is published, the seeds can no longer be re-run on it.
