-- =====================================================================
-- QADIYA  v4.3  — a clue can be embodied by a police evidence item
-- (needed to compare the player's board / proofs with the ground truth)
-- Apply as neondb_owner, then: npx prisma db pull && npx prisma generate
-- =====================================================================
BEGIN;

ALTER TABLE clues
    ADD COLUMN evidence_id BIGINT REFERENCES evidence_items(evidence_id) ON DELETE SET NULL;
CREATE INDEX ix_clues_evidence ON clues(evidence_id);

-- the evidence must be police material of the same case
CREATE FUNCTION trg_clue_evidence() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.evidence_id IS NOT NULL THEN
        PERFORM qd_assert_case(NEW.case_id, 'evidence', NEW.evidence_id::TEXT);
        IF (SELECT origin_type FROM evidence_items WHERE evidence_id = NEW.evidence_id) <> 'police' THEN
            RAISE EXCEPTION 'clue can only point to police evidence (evidence %)', NEW.evidence_id;
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER chk_clue_evidence
    BEFORE INSERT OR UPDATE OF evidence_id, case_id ON clues
    FOR EACH ROW EXECUTE FUNCTION trg_clue_evidence();

COMMIT;
