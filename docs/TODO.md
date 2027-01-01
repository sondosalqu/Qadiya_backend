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

## Signed file links (protectedFiles)

**`FILE_URL_SECRET` is required in production.** `src/config/env-schema.ts` refuses to start when
`NODE_ENV=production` and the key is missing, empty or weak (shorter than 32 characters, equal to `JWT_SECRET`,
too simple, or a placeholder). The check runs when `config/env.ts` is first imported, before the app is built
and before `listen`, and its messages name the variable, never a value
(`tests/unit/env-schema.test.ts`, `tests/unit/env-startup.test.ts`).
Generate it with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`, never reuse `JWT_SECRET`.

With the key set, `src/server.ts` builds `createApp({ protectFiles: fileSigningEnabled() })`, so the guard is on:
- `src/middleware/protectedFiles.ts` guards `/media` and `/uploads` before `express.static`: a sensitive file
  (Part B, inside a device, shared with a sensitive row, a player's crop, unknown to the database) only with a
  valid signature, else 404; a database error fails closed (404).
- every file link the API sends is signed after its own checks (`toPublicUrl` → `signFileLink`).
- device files: opening a device is recorded once (`lock.service.ts`, `open_container`), and
  `loadDeviceFileForPlayer` requires it for THIS player, plus the unlock of a hidden file (404 otherwise).
- `/api/files/:id` (Maiar's device links) checks its own JWT_SECRET signature (403) and the player's access again.
Tested in `tests/api/file-access.test.ts` (players A and B, devices, signatures, paths).

Development without the key: allowed, with a warning; signed links are OFF and only Maiar's narrow fallback
(`middleware/protectFiles.ts`) runs: it 404s guessable (seed-named) files inside a device, and nothing else
(`tests/api/file-access-unsigned.test.ts`). Never deploy that way.

- Known limit: a signed link works for whoever holds it until it expires (6 hours). `<img>` cannot send a token.
- Known limit: the guard compares file paths in lower case (the Windows disk is case-insensitive). On a
  case-sensitive disk (Linux), two files that differ only by case would share one decision; uploads get
  lower-case UUID names, so keep it that way (and use cloud storage, see "Before the deploy").

## Import Review (signed original, Review changes)

- The preview signs what the reader made (`import-original.service.ts`; key derived from `FILE_URL_SECRET`). Validate and
  commit compare the edited case with it (`importer/changes.ts`); each change that matters is confirmed on its own, and
  what can be done about each reading error is in `importer/issue-policy.ts` (an error that is not listed there blocks).
- **Backend and web go out together.** An older web sends no signed original, so its imports are refused (422 `ORIGINAL_REQUIRED`).
- **Intended difference: QD-001 now has a warning.** `QD-001_Police_Case_File.docx` has a section "8. Recommendation" in
  Part C. The reader has no place for it and used to drop it without a word. It is now `UNKNOWN_PART_C_SECTION`
  (`C1 > 8. Recommendation`): the text is shown and the admin confirms that the case is saved without it. It is a warning,
  so it does not block, and the rest of the extraction is the same as before (`tests/importer/old-files.test.ts`).
  The QD-001 already in the database is not touched.
- Known limit: who confirmed what is not stored (it needs a table, so a migration).
- Known limit: text typed on the divider pages of Parts A and B is still not reported.

## Before the hand-in

- [x] **Hidden files must come from an endpoint that checks access, not from the open `/uploads`.**
  Done with signed links, see "Signed file links" above (the key is required in production).

## Before the deploy

- [ ] **Move file storage to a cloud service (Cloudinary or Cloudflare R2).**
  Files are now written to the server disk (`uploads/`, served under `/media`). Most hosts wipe that
  disk on every deploy or restart, so every image would be lost. Write a new implementation of
  `FileStorage` (`src/services/storage.service.ts`: `save(buffer, mime) → { url, key }`, `remove(key)`);
  nothing else has to change. Keep the random UUID names.
- [ ] **Bulk upload memory.** `POST /media/bulk` keeps the files in memory (up to 60 files, 50 MB each).
  With cloud storage, stream or limit the total size of one request.

## Draft reopen (a saved case, opened again)

- `GET /api/admin/cases` lists the drafts; `/:caseId/case-file` is the saved Case File (Parts A and B) and
  `/:caseId/solution` is Part C on its own. Read only, admins only, `no-store`. The web page is `#admin-case/<id>/<tab>`.
- What the import listed as NOT SAVED is not in the database, so it cannot be shown again.
- The same Word file again: a taken number is refused with the saved case in `existing`; changing the number of a file
  whose own number is saved must be confirmed; the same title is only a warning.
- Two admins (Phase B, parts one and two: Points, unlock rules, Characters): `game-rules` sends `points_version` and a `version` with every
  rule; `PUT /points` and `PUT`/`DELETE /unlock-rules/:ruleId` need it in `If-Match` (428 without it, 409 `DRAFT_CHANGED`
  with `current` when it is old). `draft-version.service.ts` has the shared functions. The backend and the web page go out
  together: an older page gets 428. Media, regions and publish do not check versions yet.
- Characters: `knowledge` sends every person with `sheet_version` (personality, way of speaking, facts) and `look_version`
  (voice, 3D look). `PUT /persons/:personId/knowledge` saves one of the two parts and needs its version; a body with both
  parts is 422. The page merges facts by `knowledge_id` only, never by their text (`Qadiya_web/src/state/sheetMerge.ts`).
- **Regions are not protected when two admins edit the same case.** `saveRegions` replaces the whole list of one image,
  without `withDraftCase` and without a version. It needs a change in `admin-regions.service.ts` and
  `AdminRegionsPage.tsx` (Mayar). "Last saved" in the list does not move with regions for the same reason.
- `RegionsTab.tsx` knows about unsaved regions from the editor's own "Save regions" button (a web test checks its form).
  When the editor can report it (e.g. an `onDirtyChange` prop), use that instead.

## Final conclusion (FINAL RECKONING)

- [x] The Forensic Lab counts in the score: a clue only a comparison gives is "missed" when it was not collected, and a
  comparison saved as a finding is evidence (`tests/api/conclusion.test.ts`).
- [ ] **No admin page writes `comparison_rules` yet.** A clue that only the Lab can give needs its pair of regions written in
  the database; the publish check already reads them.
- [ ] **Lab before/after, for Mayar to decide:** a player who compares two whole frames sees the change but gets no clue when
  the region is small: `hits()` in `lab.service.ts` wants the player's box to overlap the region by `min_overlap` (0.30).
  Until then, draw the region of B large, or lower "Match needed" before publishing.
- [ ] **Text of `digital` evidence cannot be read:** OCR accepts `image` and `document` only, and the importer saves logs as `digital`,
  even when the file is a picture (`NOT_READABLE`).
- [ ] **People whose sex the case does not say get a neutral automatic choice (a man).** The import review and the Characters
  page name them and ask. A case published before this cannot change any more, so its people stay as they are.
- [ ] **The voice is not finished until a real line was heard.** It needs `GEMINI_API_KEY` in `.env`; the tests replace Google's answer.
- **QD-001 on the test branch has no solution** (`CASE_HAS_NO_SOLUTION`): it was saved as published on 2026-10-23, before
  the import API (2026-11-05) and the publish checks (2026-12-04, v4.9 and v4.10). A new case cannot get there.
