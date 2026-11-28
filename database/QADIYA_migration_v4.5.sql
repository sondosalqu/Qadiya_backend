-- QADIYA migration v4.5
-- Social posts get a stable code (POST-01, POST-02 ...) like evidence and scenes got in v4.2,
-- so the media step can name and match their images (post_01.jpg).
-- Already applied on the shared database; kept here so the history is complete.
BEGIN;
ALTER TABLE social_posts ADD COLUMN code VARCHAR(20);
ALTER TABLE social_posts ADD CONSTRAINT uq_post_code UNIQUE (case_id, code);
COMMIT;
