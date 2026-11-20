-- =====================================================================
-- QADIYA  v4.2  — Admin cropping: evidence codes + region ↔ evidence link
-- Apply ONCE on the shared DB as the owner (neondb_owner):
--   psql "<OWNER_URL>" -f QADIYA_migration_v4.2.sql
-- Then:  npx prisma db pull   &&   npx prisma generate
-- =====================================================================
BEGIN;

-- 1) Clear names for police evidence: E-01, E-13 ...  (investigator findings keep F-001 in findings.display_code)
ALTER TABLE evidence_items ADD COLUMN code VARCHAR(20);

-- give existing police evidence a code: E-01, E-02 ... per case
UPDATE evidence_items e
   SET code = 'E-' || lpad(n.rn::text, 2, '0')
  FROM (SELECT evidence_id,
               row_number() OVER (PARTITION BY case_id ORDER BY display_order, evidence_id) AS rn
          FROM evidence_items WHERE origin_type = 'police') n
 WHERE e.evidence_id = n.evidence_id;

ALTER TABLE evidence_items
    ADD CONSTRAINT uq_evidence_code UNIQUE (case_id, code),
    ADD CONSTRAINT ck_evidence_code CHECK (
        (origin_type = 'police'       AND code IS NOT NULL) OR
        (origin_type = 'investigator' AND code IS NULL) );

-- 2) Clear names for scenes: main_hall, workshop ...
ALTER TABLE crime_scenes ADD COLUMN code VARCHAR(30);
ALTER TABLE crime_scenes ADD CONSTRAINT uq_scene_code UNIQUE (case_id, code);

-- 3) A rectangle cut by the admin can show a police evidence item
ALTER TABLE image_regions
    ADD COLUMN linked_evidence_id BIGINT REFERENCES evidence_items(evidence_id) ON DELETE SET NULL,
    ADD COLUMN crop_url TEXT;                         -- the cropped image saved by the backend
CREATE INDEX ix_regions_linked_evidence ON image_regions(linked_evidence_id);

-- linked evidence must be POLICE material of the SAME case
CREATE FUNCTION trg_region_linked_evidence() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.linked_evidence_id IS NOT NULL THEN
        PERFORM qd_assert_case(NEW.case_id, 'evidence', NEW.linked_evidence_id::TEXT);
        IF (SELECT origin_type FROM evidence_items WHERE evidence_id = NEW.linked_evidence_id) <> 'police' THEN
            RAISE EXCEPTION 'region can only be linked to police evidence (evidence %)', NEW.linked_evidence_id;
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER chk_region_linked_evidence
    BEFORE INSERT OR UPDATE OF linked_evidence_id, case_id ON image_regions
    FOR EACH ROW EXECUTE FUNCTION trg_region_linked_evidence();

COMMIT;
