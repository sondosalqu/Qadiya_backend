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

- [ ] **`persons.code` column (migration v4.6).**
  Persons have no code yet: in the media step `P-02.jpg` means "the 2nd person by `display_order`".
  If the order changes, the names point to other people. Add `persons.code` (like `evidence_items.code`
  in v4.2 and `social_posts.code` in v4.5), fill it at import (`P-01` …), and match media by it.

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

## Before the deploy

- [ ] **Move file storage to a cloud service (Cloudinary or Cloudflare R2).**
  Files are now written to the server disk (`uploads/`, served under `/media`). Most hosts wipe that
  disk on every deploy or restart, so every image would be lost. Write a new implementation of
  `FileStorage` (`src/services/storage.service.ts`: `save(buffer, mime) → { url, key }`, `remove(key)`);
  nothing else has to change. Keep the random UUID names.
- [ ] **Bulk upload memory.** `POST /media/bulk` keeps the files in memory (up to 60 files, 50 MB each).
  With cloud storage, stream or limit the total size of one request.
