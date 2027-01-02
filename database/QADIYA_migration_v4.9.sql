-- =====================================================================
--  QADIYA migration v4.9 — a published case cannot change (Draft Only)
-- ---------------------------------------------------------------------
--  The backend checks this first (assertDraftCase: SELECT ... FOR UPDATE on the case row,
--  in the same transaction as the write). These triggers are the second layer: they hold
--  for every write, also one that does not go through assertDraftCase (raw SQL, a new
--  service, a teammate's endpoint that was not changed yet).
--
--  The life of a case:   draft ──publish──▶ published ──▶ archived
--    * a case is created as a draft (INSERT of a published case is refused);
--    * a draft can change freely and can be published;
--    * a published case does not change: no column (costs, initial points, title, cover …),
--      and never back to draft. The only change is published → archived (nothing else in
--      the same UPDATE);
--    * an archived case does not change at all;
--    * a published or archived case is not deleted. The one exception is the test
--      branch's cleanup role (qadiya_test_cleanup, created by a separate test-only script,
--      never by this file) and only for cases numbered TEST-…: the app's own role can never
--      delete a published case.
--
--  The content of a case (what the player can discover and the rules of the game) changes
--  only while the case is a draft:
--    persons, person_connections, statements, police_reports, police_observations,
--    social_posts, social_post_tags, crime_scenes, clues, image_regions, unlock_rules,
--    comparison_rules, character_knowledge, case_solutions, solution_clues,
--    solution_culprits, solution_relationships, solution_timeline,
--    evidence_items with origin_type = 'police'.
--  evidence_items of the players (origin_type = 'investigator') are not content: they are
--  created during the investigation; their owner columns stay immutable (ro_owner).
--
--  Each content write takes FOR SHARE on its case row: a publish running at the same time
--  (UPDATE of that row) waits for the write to commit, or the write waits for the publish
--  and then sees "published" and is refused. Nothing slips in between.
--
--  A row is let through without the check only when its case no longer exists: that is the
--  ON DELETE CASCADE of a case being deleted (a draft, or a TEST- case by the cleanup role).
--  An INSERT/UPDATE pointing to a missing case is refused by its foreign key anyway.
--
--  TRUNCATE of the cases or of a content table is refused while any case is not a draft.
--
--  Not covered by triggers: the owner of the tables (today the app's own role,
--  neondb_owner) can ALTER/DISABLE/DROP a trigger — see the limits in the 3.2/3.3 reports.
--  Maintenance that must rewrite a published case (for example storage keys) is agreed and
--  run on purpose; it is not part of this file.
--
--  Every error starts with [QD_NOT_A_DRAFT]: the API answers it with 409 NOT_A_DRAFT.
--  Run with psql, one transaction; the checks at the end roll everything back on failure.
-- =====================================================================

BEGIN;

-- the case of a content row must be a draft (or gone: the cascade of its deletion)
CREATE FUNCTION qd_assert_case_draft(p_case BIGINT, p_table TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE s TEXT;
BEGIN
    IF p_case IS NULL THEN RETURN; END IF;
    SELECT publish_status INTO s FROM cases WHERE case_id = p_case FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;           -- deleted in this statement (cascade); a bad id fails its FK
    IF s <> 'draft' THEN
        RAISE EXCEPTION '[QD_NOT_A_DRAFT] case % is %: % can no longer change', p_case, s, p_table;
    END IF;
END $$;

-- one function for every content table; TG_ARGV[0] says how to find the case of a row
CREATE FUNCTION trg_content_draft_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE r JSONB; rows JSONB[];
BEGIN
    rows := CASE TG_OP WHEN 'INSERT' THEN ARRAY[to_jsonb(NEW)]
                       WHEN 'DELETE' THEN ARRAY[to_jsonb(OLD)]
                       ELSE ARRAY[to_jsonb(OLD), to_jsonb(NEW)] END;   -- UPDATE: the case it leaves and the one it enters
    FOREACH r IN ARRAY rows LOOP
        IF TG_TABLE_NAME = 'evidence_items' AND r->>'origin_type' <> 'police' THEN
            CONTINUE;                                                -- a player's own evidence
        END IF;
        PERFORM qd_assert_case_draft(CASE TG_ARGV[0]
            WHEN 'case_id'   THEN (r->>'case_id')::BIGINT
            WHEN 'person_id' THEN (SELECT case_id FROM persons      WHERE person_id = (r->>'person_id')::BIGINT)
            WHEN 'post_id'   THEN (SELECT case_id FROM social_posts WHERE post_id   = (r->>'post_id')::BIGINT)
        END, TG_TABLE_NAME);
    END LOOP;
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- the case row itself: created as a draft, frozen once published, deleted only as a draft
CREATE FUNCTION trg_case_draft_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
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
            IF NEW.publish_status IN ('draft', 'published') THEN RETURN NEW; END IF;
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

CREATE FUNCTION trg_no_truncate_published() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM cases WHERE publish_status <> 'draft') THEN
        RAISE EXCEPTION '[QD_NOT_A_DRAFT] % cannot be truncated while a case is published', TG_TABLE_NAME;
    END IF;
    RETURN NULL;
END $$;

CREATE TRIGGER frz_case BEFORE INSERT OR UPDATE OR DELETE ON cases
    FOR EACH ROW EXECUTE FUNCTION trg_case_draft_only();
CREATE TRIGGER frz_truncate BEFORE TRUNCATE ON cases
    FOR EACH STATEMENT EXECUTE FUNCTION trg_no_truncate_published();

DO $$
DECLARE t TEXT[];
BEGIN
    FOREACH t SLICE 1 IN ARRAY ARRAY[
        ['persons', 'case_id'], ['person_connections', 'case_id'], ['statements', 'case_id'],
        ['police_reports', 'case_id'], ['police_observations', 'case_id'], ['social_posts', 'case_id'],
        ['crime_scenes', 'case_id'], ['clues', 'case_id'], ['image_regions', 'case_id'],
        ['unlock_rules', 'case_id'], ['comparison_rules', 'case_id'], ['evidence_items', 'case_id'],
        ['case_solutions', 'case_id'], ['solution_clues', 'case_id'], ['solution_culprits', 'case_id'],
        ['solution_relationships', 'case_id'], ['solution_timeline', 'case_id'],
        ['character_knowledge', 'person_id'], ['social_post_tags', 'post_id']]
    LOOP
        EXECUTE format('CREATE TRIGGER frz_content BEFORE INSERT OR UPDATE OR DELETE ON %I
                        FOR EACH ROW EXECUTE FUNCTION trg_content_draft_only(%L)', t[1], t[2]);
        EXECUTE format('CREATE TRIGGER frz_truncate BEFORE TRUNCATE ON %I
                        FOR EACH STATEMENT EXECUTE FUNCTION trg_no_truncate_published()', t[1]);
    END LOOP;
END $$;

-- checks: every trigger is in place, and no case is already broken by the new rules
DO $$
DECLARE n INT;
BEGIN
    SELECT count(*) INTO n FROM pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgname IN ('frz_case', 'frz_content', 'frz_truncate');
    IF n <> 1 + 19 + 20 THEN
        RAISE EXCEPTION 'v4.9 check failed: expected 40 draft-only triggers, found %', n;
    END IF;
    IF EXISTS (SELECT 1 FROM cases WHERE publish_status NOT IN ('draft', 'published', 'archived')) THEN
        RAISE EXCEPTION 'v4.9 check failed: a case has an unknown publish_status';
    END IF;
END $$;

COMMIT;
