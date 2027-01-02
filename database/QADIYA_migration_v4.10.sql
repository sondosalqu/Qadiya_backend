-- =====================================================================
--  QADIYA migration v4.10 — a draft is published only after the publish checks
-- ---------------------------------------------------------------------
--  Needs v4.9 (it replaces its trigger function trg_case_draft_only, same trigger frz_case).
--
--  v4.9 let any UPDATE turn a draft into a published case. The publish step of the API
--  (case-import.service publishCase) runs every check first (images, solution, CCTV, and the
--  Step 3.5 reachability of every Part B item and critical clue), in one transaction with the
--  case row locked, and only then publishes. A plain
--        UPDATE cases SET publish_status = 'published' ...
--  skipped all of that. From now on the database lets a draft become published only in a
--  transaction that said so first:
--        SELECT set_config('qadiya.publish_checked', '<case_id>', true);   -- true = this transaction only
--  publishCase does it right after its checks pass, in the same transaction.
--
--  LIMITS (on purpose, written down): this is a guard against mistakes, not a security boundary.
--    * Anyone who can run SQL as the app's role can set the same setting and publish.
--    * The owner of the tables (today the app's role, neondb_owner) can also disable or replace
--      the trigger itself.
--  The real boundary is the database roles (see the 3.5 report): a runtime role for the app that
--  does not own the tables and cannot ALTER them, and publishing through a SECURITY DEFINER function
--  owned by a separate role. Not done here: it needs a change in Neon and in .env.
--
--  Unchanged from v4.9: a case is created as a draft; a published case never changes and never goes
--  back to draft; published → archived only; a published case is deleted only by the test cleanup
--  role, only TEST- cases.
--
--  Run with psql, one transaction; the check at the end rolls everything back on failure.
-- =====================================================================

BEGIN;

CREATE OR REPLACE FUNCTION trg_case_draft_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE same_except TEXT[] := ARRAY['publish_status', 'updated_at'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.publish_status <> 'draft' THEN
            RAISE EXCEPTION '[QD_NOT_A_DRAFT] a case is created as a draft and published by the publish step';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.publish_status = 'draft' THEN
            IF NEW.publish_status = 'draft' THEN RETURN NEW; END IF;
            IF NEW.publish_status = 'published' THEN
                -- v4.10: only after the publish checks of this same transaction
                IF current_setting('qadiya.publish_checked', true) IS DISTINCT FROM OLD.case_id::text THEN
                    RAISE EXCEPTION '[QD_NOT_A_DRAFT] case % can only be published by the publish step (after its checks)', OLD.case_id;
                END IF;
                RETURN NEW;
            END IF;
            RAISE EXCEPTION '[QD_NOT_A_DRAFT] a draft can only be published (not %)', NEW.publish_status;
        END IF;
        IF OLD.publish_status = 'published' AND NEW.publish_status = 'archived'
           AND (to_jsonb(NEW) - same_except) = (to_jsonb(OLD) - same_except) THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION '[QD_NOT_A_DRAFT] case % is %: it can no longer change', OLD.case_id, OLD.publish_status;
    END IF;

    -- DELETE
    IF OLD.publish_status = 'draft' THEN RETURN OLD; END IF;
    IF current_user = 'qadiya_test_cleanup' AND OLD.case_number LIKE 'TEST-%' THEN RETURN OLD; END IF;
    RAISE EXCEPTION '[QD_NOT_A_DRAFT] case % is %: it cannot be deleted', OLD.case_id, OLD.publish_status;
END $$;

-- checks: v4.9 is there (the trigger uses this function) and the function now asks for the publish check
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'frz_case' AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'v4.10 check failed: v4.9 (trigger frz_case) is not applied';
    END IF;
    IF position('qadiya.publish_checked' IN pg_get_functiondef('trg_case_draft_only'::regproc)) = 0 THEN
        RAISE EXCEPTION 'v4.10 check failed: trg_case_draft_only does not check the publish step';
    END IF;
END $$;

COMMIT;
