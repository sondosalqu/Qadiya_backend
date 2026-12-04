-- =====================================================================
--  QADIYA migration v4.8 — the points ledger cannot be erased
-- ---------------------------------------------------------------------
--  progress_activity is the ledger of every player's points (qd_spend_points writes it).
--  It was append-only for UPDATE (ro_ledger) but a row could still be DELETEd, the table
--  TRUNCATEd, or the whole ledger of a player erased by deleting his case_progress row.
--
--  The rules below do NOT rely on pg_trigger_depth(): a row may go only when the thing that
--  owns it is really gone, which a direct statement can never fake:
--    1. a ledger row is deleted only when its case_progress row no longer exists
--       (the ON DELETE CASCADE from case_progress);
--    2. TRUNCATE of the ledger is refused (also TRUNCATE ... CASCADE from another table);
--    3. a case_progress row is deleted only when its case or its user no longer exists
--       (the ON DELETE CASCADE from cases / users) — otherwise deleting it would erase
--       the ledger through rule 1;
--    4. ON DELETE SET NULL of ref_evidence_id / ref_session_id / ref_comparison_id works:
--       ro_ledger now lets through an UPDATE that only clears those references (before,
--       deleting a record a ledger row pointed to failed with "append-only").
--
--  Kept: deleting a draft case (admin), deleting a user, the API tests' cleanup (they
--  delete their cases and users) — all of them go through rules 1 and 3.
--
--  Not covered by triggers: the owner of the tables (today the app's own role,
--  neondb_owner) can still ALTER/DISABLE/DROP a trigger. See "Limits" in the report:
--  a separate runtime role without ownership is the real fix.
--
--  Run with psql, one transaction; the checks at the end roll everything back on failure.
-- =====================================================================

BEGIN;

-- 1) no DELETE of a ledger row while its player's progress exists
CREATE FUNCTION trg_ledger_no_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM case_progress WHERE progress_id = OLD.progress_id) THEN
        RAISE EXCEPTION 'progress_activity is append-only: ledger entries are never deleted';
    END IF;
    RETURN OLD;                         -- its case_progress is gone: the cascade may remove it
END $$;

CREATE TRIGGER ro_ledger_delete BEFORE DELETE ON progress_activity
    FOR EACH ROW EXECUTE FUNCTION trg_ledger_no_delete();

-- 2) no TRUNCATE of the ledger
CREATE FUNCTION trg_ledger_no_truncate() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'progress_activity is append-only: it cannot be truncated';
END $$;

CREATE TRIGGER ro_ledger_truncate BEFORE TRUNCATE ON progress_activity
    FOR EACH STATEMENT EXECUTE FUNCTION trg_ledger_no_truncate();

-- 3) a player's progress goes only with its case or its user
CREATE FUNCTION trg_progress_no_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM cases WHERE case_id = OLD.case_id)
       AND EXISTS (SELECT 1 FROM users WHERE user_id = OLD.user_id) THEN
        RAISE EXCEPTION 'case_progress % cannot be deleted on its own (it holds the points ledger); delete the case or the user', OLD.progress_id;
    END IF;
    RETURN OLD;
END $$;

CREATE TRIGGER ro_progress_delete BEFORE DELETE ON case_progress
    FOR EACH ROW EXECUTE FUNCTION trg_progress_no_delete();

-- 4) append-only, except clearing a reference (ON DELETE SET NULL of the ref_* columns)
CREATE OR REPLACE FUNCTION trg_ledger_append_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE refs TEXT[] := ARRAY['ref_evidence_id', 'ref_session_id', 'ref_comparison_id'];
BEGIN
    IF (to_jsonb(NEW) - refs) = (to_jsonb(OLD) - refs)
       AND (NEW.ref_evidence_id   IS NULL OR NEW.ref_evidence_id   IS NOT DISTINCT FROM OLD.ref_evidence_id)
       AND (NEW.ref_session_id    IS NULL OR NEW.ref_session_id    IS NOT DISTINCT FROM OLD.ref_session_id)
       AND (NEW.ref_comparison_id IS NULL OR NEW.ref_comparison_id IS NOT DISTINCT FROM OLD.ref_comparison_id) THEN
        RETURN NEW;                     -- only references cleared (or nothing changed)
    END IF;
    RAISE EXCEPTION 'progress_activity is append-only';
END $$;

-- checks: every trigger is in place, or nothing of this file stays
DO $$
DECLARE n INT;
BEGIN
    SELECT count(*) INTO n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE NOT t.tgisinternal
       AND (c.relname, t.tgname) IN (('progress_activity', 'ro_ledger'), ('progress_activity', 'ro_ledger_delete'),
                                     ('progress_activity', 'ro_ledger_truncate'), ('case_progress', 'ro_progress_delete'));
    IF n <> 4 THEN
        RAISE EXCEPTION 'v4.8 check failed: expected 4 ledger triggers, found %', n;
    END IF;
END $$;

COMMIT;
