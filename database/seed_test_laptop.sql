
BEGIN;

INSERT INTO clues (case_id, code, title, description) VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'DEV-LAPTOP-01', 'Laptop', 'Layla Haddad'),
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'CL-TRANSFER-2210', 'Transfer to account ending 2210', 'Bank statement: 45,000 transferred on 11/03 to an account ending in 2210.')
ON CONFLICT (case_id, code) DO NOTHING;


INSERT INTO evidence_items (case_id, origin_type, code, media_type, title, description, source,
                            file_url, collected_at, collected_location, is_hidden_initially, display_order)
SELECT c.case_id, 'police', f.code, f.media, f.title, f.descr, 'Laptop (Layla Haddad)',
       f.url, f.at::timestamptz, 'DEV-LAPTOP-01', FALSE, f.ord
FROM cases c
CROSS JOIN (VALUES
  ('E-11', 'image',    'inbox_email.png',    'Email from K. opened on the laptop.', 'test-usb/inbox_email.png',    '2026-03-11 21:14+02', 1),
  ('E-12', 'document', 'bank_statement.pdf', 'Bank statement saved on the laptop.', 'test-usb/bank_statement.png', '2026-03-12 09:00+02', 2)
) AS f(code, media, title, descr, url, at, ord)
WHERE c.case_number = 'TEST-USB-01';


UPDATE image_regions
SET clue_id = (SELECT clue_id FROM clues cl JOIN cases c USING (case_id)
               WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'DEV-LAPTOP-01'),
    revealed_text = '4819',
    observed_details = 'Laptop. On the right side of the table, partly covered by papers. The screen wakes up when touched and asks for a password.'
WHERE case_id = (SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01')
  AND scene_id IS NOT NULL
  AND observed_details LIKE 'Laptop.%';


INSERT INTO image_regions (case_id, scene_id, evidence_id, region_type, x, y, w, h,
                           observed_details, revealed_text, clue_id, min_overlap)
VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 NULL,
 (SELECT evidence_id FROM evidence_items e JOIN cases c USING (case_id)
  WHERE c.case_number = 'TEST-USB-01' AND e.code = 'E-12'),
 'text', 0.03636, 0.41857, 0.92727, 0.03857,
 'A row in the transactions table.',
 '11/03/2026  Transfer to ****2210  -45,000.00',
 (SELECT clue_id FROM clues cl JOIN cases c USING (case_id) WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'CL-TRANSFER-2210'),
 0.30);

UPDATE evidence_items e
SET container_clue_id = cl.clue_id
FROM clues cl
WHERE cl.case_id = e.case_id
  AND cl.code = e.collected_location
  AND e.case_id = (SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01')
  AND e.origin_type = 'police'
  AND e.container_clue_id IS NULL;

COMMIT;

SELECT cl.code AS clue, r.region_type,
       CASE WHEN r.scene_id IS NOT NULL THEN 'scene' ELSE 'file' END AS on_what,
       r.revealed_text
FROM image_regions r
JOIN cases c USING (case_id)
JOIN clues cl ON cl.clue_id = r.clue_id
WHERE c.case_number = 'TEST-USB-01' AND cl.code IN ('DEV-LAPTOP-01', 'CL-TRANSFER-2210');
