-- =====================================================================
--  QADIYA migration v4.10.1 — a fact tied to a clue is deleted with its clue
-- ---------------------------------------------------------------------
--  Independent of v4.8–v4.10 (works on the v4 schema with or without them).
--  Not v4.11: that number is kept for the voice and appearance design.
--
--  THE BUG
--    character_knowledge.reveal_clue_id → clues had ON DELETE SET NULL, but the table also has
--        CHECK (disclosure <> 'on_confront' OR reveal_clue_id IS NOT NULL)
--    So deleting a clue that an on_confront fact points to tried to set reveal_clue_id to NULL,
--    the CHECK refused it, and the whole delete failed. That blocked:
--      * deleting a clue from a draft (when a fact points to it);
--      * deleting a whole case (draft delete, or the test cleanup of a TEST- case), because the
--        cascade from cases → clues hits the same row.
--
--  THE FIX
--    The same foreign key (same name, same column, same target) with ON DELETE CASCADE:
--    an on_confront fact is about one clue and means nothing without it, so it goes with it.
--    Facts with no clue (free / never) are not touched. No column and no CHECK changes.
--
--  WHAT DOES NOT CHANGE
--    * A clue of a published case still cannot be deleted: frz_content (v4.9) on clues refuses
--      the DELETE before any cascade runs. The cascade itself also passes frz_content on
--      character_knowledge, so it can only happen where deleting the fact directly is allowed.
--    * Published TEST- cases are still deleted only by the qadiya_test_cleanup role.
--    * The ALTER deletes no rows: it only changes what happens on future deletes.
--
--  Run with psql, one transaction; the check at the end rolls everything back on failure.
-- =====================================================================

BEGIN;

ALTER TABLE character_knowledge
    DROP CONSTRAINT fk_knowledge_clue,
    ADD  CONSTRAINT fk_knowledge_clue
         FOREIGN KEY (reveal_clue_id) REFERENCES clues(clue_id) ON DELETE CASCADE;

DO $$
DECLARE
    v_del  "char";
    v_def  TEXT;
BEGIN
    SELECT confdeltype, pg_get_constraintdef(oid) INTO v_del, v_def
      FROM pg_constraint
     WHERE conrelid = 'character_knowledge'::regclass AND conname = 'fk_knowledge_clue';
    IF v_del IS DISTINCT FROM 'c' THEN
        RAISE EXCEPTION 'v4.10.1: fk_knowledge_clue is not ON DELETE CASCADE (%)', v_def;
    END IF;
    IF v_def <> 'FOREIGN KEY (reveal_clue_id) REFERENCES clues(clue_id) ON DELETE CASCADE' THEN
        RAISE EXCEPTION 'v4.10.1: unexpected fk_knowledge_clue: %', v_def;
    END IF;
    -- the CHECK that ties on_confront to a clue is still there
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'character_knowledge'::regclass AND contype = 'c'
                      AND pg_get_constraintdef(oid) LIKE '%on_confront%reveal_clue_id IS NOT NULL%') THEN
        RAISE EXCEPTION 'v4.10.1: the on_confront CHECK is missing';
    END IF;
END $$;

COMMIT;
