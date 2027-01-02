-- =====================================================================
--  QADIYA migration v4.10.2 — the interview record is kept, and still goes with its case or player
-- ---------------------------------------------------------------------
--  Needs v4.8 (ro_progress_delete) and v4.10.1 (fk_knowledge_clue CASCADE); checked below.
--  Not v4.11: that number is kept for the voice and appearance design.
--
--  THE BUG
--    Three foreign keys into the interview record were ON DELETE SET NULL:
--      progress_revealed_facts.message_id     → interview_messages
--      interview_messages.confront_finding_id → findings
--      findings.src_message_id                → interview_messages
--    SET NULL is an UPDATE of the child row, and those rows may not change:
--      * ro_owner makes progress_revealed_facts.message_id and
--        interview_messages.confront_finding_id immutable;
--      * a confrontation message must keep its finding (CHECK message_type <> 'confrontation'
--        OR confront_finding_id IS NOT NULL);
--      * chk_refs re-checks the row against its progress, which is already gone during a
--        case or account delete ('progress <NULL> not found').
--    So deleting a case or a player account that has interview data always failed, and a single
--    message or finding was refused only by accident (through ro_owner).
--
--  THE FIX
--    The same three foreign keys (same names, columns and targets) as
--        ON DELETE NO ACTION  DEFERRABLE INITIALLY DEFERRED
--    The check runs at COMMIT, after every cascade of the transaction has run:
--      * deleting a case, or a player account, removes the whole interview record of that
--        progress (sessions, messages, revealed facts, findings) in any cascade order;
--      * deleting on its own a message that a revealed fact or a finding points to, or a finding
--        that a confrontation points to (or its evidence item), or an interview session, fails;
--      * deleting first the rows that point to a message, then the message, in one transaction,
--        is allowed: it is deliberate.
--    Not ON DELETE CASCADE: deleting one message would silently delete the facts the player
--    revealed and the findings made from it. Not plain NO ACTION: it is checked in the middle of
--    the cascade and refuses case and account deletes.
--
--  WHAT DOES NOT CHANGE
--    * No row is changed or deleted; only what happens on future deletes.
--    * case_progress still cannot be deleted on its own (v4.8, ro_progress_delete).
--    * Published TEST- cases are still deleted only by the qadiya_test_cleanup role (v4.9).
--    * timeline_events.src_message_id stays ON DELETE CASCADE.
--
--  Prisma cannot express DEFERRABLE: prisma/schema.prisma says onDelete: NoAction, and this file
--  is the only place that makes the three checks deferred.
--
--  Run with psql, one transaction. Any unexpected schema stops it before or after the change and
--  rolls everything back.
-- =====================================================================

BEGIN;
SET LOCAL lock_timeout = '10s';

-- ---------- before: the schema is the one this migration was written for ----------
DO $$
DECLARE
    r    RECORD;
    v_def TEXT;
BEGIN
    -- v4.8 and v4.10.1 are applied
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'case_progress'::regclass
                      AND tgname = 'ro_progress_delete' AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'v4.10.2: v4.8 is not applied (ro_progress_delete is missing)';
    END IF;
    IF (SELECT confdeltype FROM pg_constraint WHERE conrelid = 'character_knowledge'::regclass
          AND conname = 'fk_knowledge_clue') IS DISTINCT FROM 'c' THEN
        RAISE EXCEPTION 'v4.10.2: v4.10.1 is not applied (fk_knowledge_clue is not CASCADE)';
    END IF;

    -- the three foreign keys exist exactly as expected (SET NULL, not deferrable)
    FOR r IN SELECT * FROM (VALUES
        ('progress_revealed_facts', 'progress_revealed_facts_message_id_fkey',
         'FOREIGN KEY (message_id) REFERENCES interview_messages(message_id) ON DELETE SET NULL'),
        ('interview_messages', 'fk_msg_confront_finding',
         'FOREIGN KEY (confront_finding_id) REFERENCES findings(evidence_id) ON DELETE SET NULL'),
        ('findings', 'findings_src_message_id_fkey',
         'FOREIGN KEY (src_message_id) REFERENCES interview_messages(message_id) ON DELETE SET NULL')
    ) AS t(tbl, con, def) LOOP
        SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
         WHERE conrelid = r.tbl::regclass AND conname = r.con AND contype = 'f';
        IF v_def IS NULL THEN
            RAISE EXCEPTION 'v4.10.2: %.% is missing', r.tbl, r.con;
        END IF;
        IF v_def <> r.def THEN
            RAISE EXCEPTION 'v4.10.2: %.% is not the expected definition (already applied?): %', r.tbl, r.con, v_def;
        END IF;
    END LOOP;

    -- the guards this fix is built around are still there
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'progress_revealed_facts'::regclass AND tgname = 'ro_owner'
                      AND pg_get_triggerdef(oid) LIKE '%''message_id''%') THEN
        RAISE EXCEPTION 'v4.10.2: ro_owner on progress_revealed_facts (message_id) is missing';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'interview_messages'::regclass AND tgname = 'ro_owner'
                      AND pg_get_triggerdef(oid) LIKE '%''confront_finding_id''%') THEN
        RAISE EXCEPTION 'v4.10.2: ro_owner on interview_messages (confront_finding_id) is missing';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'interview_messages'::regclass AND contype = 'c'
                      AND pg_get_constraintdef(oid) LIKE '%confrontation%confront_finding_id IS NOT NULL%') THEN
        RAISE EXCEPTION 'v4.10.2: the confrontation CHECK on interview_messages is missing';
    END IF;
    IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
          ('chk_refs_progress_revealed_facts', 'chk_refs_interview_messages', 'chk_refs_findings')) <> 3 THEN
        RAISE EXCEPTION 'v4.10.2: a chk_refs trigger is missing';
    END IF;
END $$;

-- ---------- the change ----------
ALTER TABLE progress_revealed_facts
    DROP CONSTRAINT progress_revealed_facts_message_id_fkey,
    ADD  CONSTRAINT progress_revealed_facts_message_id_fkey
         FOREIGN KEY (message_id) REFERENCES interview_messages(message_id)
         ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE interview_messages
    DROP CONSTRAINT fk_msg_confront_finding,
    ADD  CONSTRAINT fk_msg_confront_finding
         FOREIGN KEY (confront_finding_id) REFERENCES findings(evidence_id)
         ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE findings
    DROP CONSTRAINT findings_src_message_id_fkey,
    ADD  CONSTRAINT findings_src_message_id_fkey
         FOREIGN KEY (src_message_id) REFERENCES interview_messages(message_id)
         ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

-- ---------- after: exactly the three new definitions, nothing else moved ----------
DO $$
DECLARE
    r    RECORD;
    c    RECORD;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('progress_revealed_facts', 'progress_revealed_facts_message_id_fkey',
         'FOREIGN KEY (message_id) REFERENCES interview_messages(message_id) DEFERRABLE INITIALLY DEFERRED'),
        ('interview_messages', 'fk_msg_confront_finding',
         'FOREIGN KEY (confront_finding_id) REFERENCES findings(evidence_id) DEFERRABLE INITIALLY DEFERRED'),
        ('findings', 'findings_src_message_id_fkey',
         'FOREIGN KEY (src_message_id) REFERENCES interview_messages(message_id) DEFERRABLE INITIALLY DEFERRED')
    ) AS t(tbl, con, def) LOOP
        SELECT confdeltype, condeferrable, condeferred, convalidated, pg_get_constraintdef(oid) AS d
          INTO c FROM pg_constraint
         WHERE conrelid = r.tbl::regclass AND conname = r.con AND contype = 'f';
        IF c.d IS DISTINCT FROM r.def THEN
            RAISE EXCEPTION 'v4.10.2: %.% is not the new definition: %', r.tbl, r.con, c.d;
        END IF;
        IF c.confdeltype <> 'a' OR NOT c.condeferrable OR NOT c.condeferred OR NOT c.convalidated THEN
            RAISE EXCEPTION 'v4.10.2: %.% is not NO ACTION / DEFERRABLE INITIALLY DEFERRED / validated', r.tbl, r.con;
        END IF;
    END LOOP;
    -- no other foreign key into the interview record is deferred or SET NULL by mistake
    IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint
         WHERE conrelid = 'timeline_events'::regclass AND conname = 'timeline_events_src_message_id_fkey')
       IS DISTINCT FROM 'FOREIGN KEY (src_message_id) REFERENCES interview_messages(message_id) ON DELETE CASCADE' THEN
        RAISE EXCEPTION 'v4.10.2: timeline_events_src_message_id_fkey changed unexpectedly';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'n'
                 AND (confrelid = 'interview_messages'::regclass
                      OR (conrelid = 'interview_messages'::regclass AND confrelid = 'findings'::regclass))) THEN
        RAISE EXCEPTION 'v4.10.2: a SET NULL foreign key into the interview record is still there';
    END IF;
END $$;

COMMIT;
