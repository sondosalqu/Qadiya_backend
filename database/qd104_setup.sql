BEGIN;

INSERT INTO image_regions (case_id, evidence_id, region_type, x, y, w, h, observed_details, clue_id, min_overlap)
SELECT c.case_id, e.evidence_id, 'area', 0.660, 0.330, 0.215, 0.250,
       'Badge reader. After a few seconds the screen shows ID 0417 GRANTED.',
       cl.clue_id, 0.30
FROM cases c
JOIN evidence_items e ON e.case_id = c.case_id AND e.code = 'E-15'
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM image_regions r WHERE r.evidence_id = e.evidence_id AND r.clue_id = cl.clue_id);

INSERT INTO image_regions (case_id, evidence_id, region_type, x, y, w, h, observed_details, clue_id, min_overlap)
SELECT c.case_id, e.evidence_id, 'area', 0.420, 0.480, 0.400, 0.480,
       'Man running out. A man in a blue jacket runs down the corridor at 21:16.',
       cl.clue_id, 0.20
FROM cases c
JOIN evidence_items e ON e.case_id = c.case_id AND e.code = 'E-16'
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM image_regions r WHERE r.evidence_id = e.evidence_id AND r.clue_id = cl.clue_id);

INSERT INTO unlock_rules (case_id, trigger_type, trigger_clue_id, trigger_person_id, unlock_evidence_id, notify_message)
SELECT c.case_id, 'confront', cl.clue_id, p.person_id, e.evidence_id, 'New evidence: a blue jacket with blood stains was found at the home of Fadi Zaid.'
FROM cases c
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
JOIN persons p ON p.case_id = c.case_id AND p.code = 'P-02'
JOIN evidence_items e ON e.case_id = c.case_id AND e.code = 'E-17'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_evidence_id = e.evidence_id);

INSERT INTO unlock_rules (case_id, trigger_type, trigger_clue_id, trigger_person_id, unlock_statement_id, notify_message)
SELECT c.case_id, 'confront', cl.clue_id, p.person_id, s.statement_id, 'New statement: Fadi Zaid (second interview).'
FROM cases c
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
JOIN persons p ON p.case_id = c.case_id AND p.code = 'P-02'
JOIN statements s ON s.person_id = p.person_id AND s.title = 'Statement of: Fadi Zaid (second interview)'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_statement_id = s.statement_id);

INSERT INTO unlock_rules (case_id, trigger_type, trigger_clue_id, unlock_report_id, notify_message)
SELECT c.case_id, 'clue_found', cl.clue_id, r.report_id, 'New document: Records Analysis.'
FROM cases c
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
JOIN police_reports r ON r.case_id = c.case_id AND r.title = 'Records Analysis'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_report_id = r.report_id AND u.trigger_clue_id = cl.clue_id);

INSERT INTO unlock_rules (case_id, trigger_type, trigger_clue_id, trigger_person_id, unlock_report_id, notify_message)
SELECT c.case_id, 'confront', cl.clue_id, p.person_id, r.report_id, 'New document: Laboratory Report.'
FROM cases c
JOIN clues cl ON cl.case_id = c.case_id AND cl.code = 'CL-E15-E16'
JOIN persons p ON p.case_id = c.case_id AND p.code = 'P-02'
JOIN police_reports r ON r.case_id = c.case_id AND r.title = 'Laboratory Report'
WHERE c.case_number = 'QD-104'
  AND NOT EXISTS (SELECT 1 FROM unlock_rules u WHERE u.unlock_report_id = r.report_id);

SELECT u.trigger_type, cl.code AS trigger_clue, p.code AS person,
       coalesce(e.code, s.title, r.title) AS unlocks, u.notify_message
FROM unlock_rules u
JOIN clues cl ON cl.clue_id = u.trigger_clue_id
LEFT JOIN persons p ON p.person_id = u.trigger_person_id
LEFT JOIN evidence_items e ON e.evidence_id = u.unlock_evidence_id
LEFT JOIN statements s ON s.statement_id = u.unlock_statement_id
LEFT JOIN police_reports r ON r.report_id = u.unlock_report_id
WHERE u.case_id = (SELECT case_id FROM cases WHERE case_number = 'QD-104');

COMMIT;
