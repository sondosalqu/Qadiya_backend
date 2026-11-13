-- QADIYA migration v4.7  (agreed by Sondos and Maiar)
--
-- 1. evidence_items.container_clue_id
--    The container (laptop, USB, diary, letter, CCTV system) an exhibit is stored in.
--    Until now the game read it from collected_location, which also holds the place
--    where the exhibit was found ("Under the table"). One column = one meaning:
--      collected_location  → the place (text)
--      container_clue_id   → the container's clue (DEV- / DOC- / BOOK- / CCTV-)
--
-- 2. persons.code  (P-01, P-02 …)
--    A stable key for people, like evidence_items.code and social_posts.code,
--    so photos (P-02.jpg) and links never depend on the display order.
--
-- Safe to run once: everything is inside one transaction.

BEGIN;

-- ---------- 1. container of an exhibit ----------
ALTER TABLE evidence_items
    ADD COLUMN container_clue_id BIGINT REFERENCES clues(clue_id) ON DELETE SET NULL;
CREATE INDEX ix_evidence_container ON evidence_items(container_clue_id) WHERE container_clue_id IS NOT NULL;

CREATE FUNCTION trg_evidence_container() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE v_code TEXT;
BEGIN
    IF NEW.container_clue_id IS NOT NULL THEN
        PERFORM qd_assert_case(NEW.case_id, 'clue', NEW.container_clue_id::TEXT);
        SELECT code INTO v_code FROM clues WHERE clue_id = NEW.container_clue_id;
        IF v_code !~ '^(DEV|DOC|BOOK|CCTV)-' THEN
            RAISE EXCEPTION 'container_clue_id must point to a container clue (DEV-/DOC-/BOOK-/CCTV-), got %', v_code;
        END IF;
        IF NEW.origin_type <> 'police' THEN
            RAISE EXCEPTION 'only police evidence can be inside a container (evidence %)', NEW.evidence_id;
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER chk_evidence_container
    BEFORE INSERT OR UPDATE OF container_clue_id, case_id ON evidence_items
    FOR EACH ROW EXECUTE FUNCTION trg_evidence_container();

-- existing data (TEST-USB-01): the container code was written in collected_location
UPDATE evidence_items e
   SET container_clue_id = c.clue_id
  FROM clues c
 WHERE c.case_id = e.case_id
   AND c.code = e.collected_location
   AND c.code ~ '^(DEV|DOC|BOOK|CCTV)-'
   AND e.origin_type = 'police';

-- ---------- 2. stable code for people ----------
ALTER TABLE persons ADD COLUMN code VARCHAR(20);

UPDATE persons p
   SET code = 'P-' || lpad(n.rn::text, 2, '0')
  FROM (SELECT person_id,
               row_number() OVER (PARTITION BY case_id ORDER BY display_order, person_id) AS rn
          FROM persons) n
 WHERE p.person_id = n.person_id;

ALTER TABLE persons ADD CONSTRAINT uq_person_code UNIQUE (case_id, code);

COMMIT;

-- After running:  npx prisma db pull  &&  npx prisma generate
-- (remove playing_with_neon from schema.prisma if it comes back)
