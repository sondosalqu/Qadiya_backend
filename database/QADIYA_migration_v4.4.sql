-- QADIYA migration v4.4
-- Scene images are uploaded after a case is imported from Word,
-- so a crime scene may exist without an image while the case is a draft.
-- Publishing a case still requires every scene to have an image (checked in the API).
BEGIN;
ALTER TABLE crime_scenes ALTER COLUMN image_url DROP NOT NULL;
COMMIT;
