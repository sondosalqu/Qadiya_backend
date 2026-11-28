# QADIYA Backend — TODO

Things that must be done before they become a problem. Each item says why and when.

## Before the player APIs are finished

- [ ] **No media link for hidden items before they are unlocked.**
  The player APIs must not return `file_url`, `thumbnail_url`, `image_url`, `photo_url`
  (or any other field) of a hidden item (`is_hidden_initially = true`) before its unlock rule
  fired for this player (`progress_unlocks`). Security rules S3 / S4 in `src/importer/schema.ts`.
  File names are random UUIDs, so a link does not tell what it shows — but whoever has the link
  can open it, so the link itself must not be sent early.
  Needs a test: a hidden evidence with a file → its URL is absent from every player response,
  then present after the unlock.

## Before admins can reorder people

- [x] **`persons.code` column (migration v4.7).** Added, filled at import (`P-01` …), and the media step
  matches `P-02.jpg` by it. Reordering people is now safe for their photos.

## Containers (laptop, USB, diary, letter, CCTV)

- [ ] **Empty `collected_location` where it holds a container code — after Maiar's game reads the container
  from `container_clue_id` and her work is merged.** Until migration v4.7, the container of an exhibit was
  written in `collected_location` (e.g. `DEV-USB-01`), and her code still reads it from there. v4.7 filled
  `container_clue_id` for the 14 exhibits of TEST-USB-01 but kept `collected_location` as it was.
  Then: `UPDATE evidence_items e SET collected_location = NULL FROM clues c WHERE c.clue_id = e.container_clue_id
  AND e.collected_location = c.code;` — so `collected_location` only means the place.
- [ ] **Make two publish warnings errors, once their admin steps exist.** "Every container has a region on a scene"
  (`CONTAINER_WITHOUT_REGION`) waits for the rectangles step, and "every hidden item has an unlock rule that
  reveals it" (`HIDDEN_WITHOUT_UNLOCK_RULE`) waits for the rules step. They are warnings now, because as errors
  no case could be published before those steps are built.

## Admin case lifecycle

- [ ] **Admin endpoint to unpublish / archive a case, instead of changing the database by hand.**
  Today a published case cannot go back: `DELETE /api/admin/cases/:caseId` refuses it (409), and media
  can only change while the case is a draft. During testing the case had to be set back to `draft`
  directly in the database. Add e.g. `POST /api/admin/cases/:caseId/unpublish` (→ `draft`) and
  `POST /api/admin/cases/:caseId/archive` (→ `archived`, already allowed by the `publish_status` CHECK),
  admin only, and decide what happens to players who already started the case (`case_progress`).

## Accounts

- [ ] **Old sessions after a password change.** Changing the password does not end sessions already
  signed in, because the token is checked by its signature only (a Remember Me token lasts 30 days).
  Add `users.password_changed_at` and refuse tokens issued before it.
- [ ] **Registering again over an unconfirmed account.** An unconfirmed account does not hold its email:
  registering again replaces its name, username and password. Someone who registers another person's
  email in the same few minutes could keep a password on that account if the owner then enters the code.
  To close it, keep the registration details aside until the code is confirmed.

## Lessons

- **SQL that changes the shared Neon database runs with `psql` directly, and its checks are inside the SQL itself**
  (a `DO` block with `RAISE EXCEPTION` when a count is not the expected one, or `GET DIAGNOSTICS` + `RAISE`).
  Not through a script that splits the statements: on 2026-11-14 such a script sent the last UPDATE and the file's
  `COMMIT` as one request, so the transaction was committed before the script's own count check could roll it back.
- **Tests that write never run on the shared database.** On 2026-11-14 a test run with `-t` left `caseId`
  undefined; Prisma drops an `undefined` filter, so `updateMany({ where: { case_id: caseId } })` changed every case.
  The data was put back from a Neon restore branch. Now `tests/api` only runs on `TEST_DATABASE_URL`
  (the Neon branch `test`) and refuses the endpoints of `DATABASE_URL` and `RESTORE_DATABASE_URL`
  (`tests/api/test-database.ts`), and a filter on an id that may be missing goes through a guard (`ours()`).

## Signed file links (protectedFiles) — finish with Maiar

Ready and tested (`tests/api/file-access.test.ts`): `src/utils/signedFiles.ts` (HMAC links, `FILE_URL_SECRET`),
`src/middleware/protectedFiles.ts` (a sensitive file only with a valid signature, fails closed), signed links in
`case-file.service.ts` and the admin media routes. The guard is mounted only by `createApp({ protectFiles: true })`.
Three changes in Maiar's files are needed before it is turned on (review them with her first):

- [ ] **`storage.service.ts` → `toPublicUrl`**: return `signFileLink(link)` instead of the plain link, so every file link
  her endpoints send (scene image, device files, pages, findings, enhance) is signed. Until then, turning the guard on
  would break those images.
- [ ] **`scene.service.ts` → `inspectPoint`**: when a player opens a device (DEV-/DOC-/BOOK-), record it once in
  `progress_activity` (`action_type 'open_container'`, `points_delta 0`, `ref_evidence_id` = the device exhibit,
  `idempotency_key 'open_container:<clue_id>'`). No migration needed.
- [ ] **`finding.service.ts` → `loadDeviceFileForPlayer`**: also require that row for THIS player's progress
  (device from `container_clue_id`, or the clue whose code is `collected_location` for the older seeds); otherwise 404.
  `getPageLines`, the three device finding kinds and enhance all go through it. Keep the `is_hidden_initially` check.
- [ ] Then: set `FILE_URL_SECRET` in `.env` (random, not `JWT_SECRET`), call `createApp({ protectFiles: true })` in
  `src/server.ts`, and turn the six `it.todo` device tests in `file-access.test.ts` into real tests.
- Known limit: a signed link works for whoever holds it until it expires (6 hours). `<img>` cannot send a token.

## Before the hand-in

- [ ] **Hidden files must come from an endpoint that checks access, not from the open `/uploads`.**
  → being done with signed links, see "Signed file links" above.
  A file of a hidden item (Part B), or of an exhibit inside a locked device, can be opened by anyone who
  has its link, because `/uploads` (and `/media`) are served without any check. The seed files have names
  that can be guessed (`test-usb/page_1.png`). Serve these files through an endpoint that checks the
  player's unlocks (`progress_unlocks`) before sending the file.

## Before the deploy

- [ ] **Move file storage to a cloud service (Cloudinary or Cloudflare R2).**
  Files are now written to the server disk (`uploads/`, served under `/media`). Most hosts wipe that
  disk on every deploy or restart, so every image would be lost. Write a new implementation of
  `FileStorage` (`src/services/storage.service.ts`: `save(buffer, mime) → { url, key }`, `remove(key)`);
  nothing else has to change. Keep the random UUID names.
- [ ] **Bulk upload memory.** `POST /media/bulk` keeps the files in memory (up to 60 files, 50 MB each).
  With cloud storage, stream or limit the total size of one request.
