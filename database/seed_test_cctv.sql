

BEGIN;


INSERT INTO clues (case_id, code, title, description) VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'CCTV-HOME-01', 'Security camera', 'Home CCTV · 2 channels'),
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'CL-PLATE-KH741', 'Grey car plate KH-7 41', 'Garage camera, 22:58: the grey car parked in B2 has plate KH-7 41.')
ON CONFLICT (case_id, code) DO NOTHING;


INSERT INTO evidence_items (case_id, origin_type, code, media_type, title, description, source,
                            file_url, collected_at, collected_location, is_hidden_initially, display_order)
SELECT c.case_id, 'police', f.code, 'video', f.title, f.descr, 'Home CCTV',
       f.url, f.at::timestamptz, 'CCTV-HOME-01', FALSE, f.ord
FROM cases c
CROSS JOIN (VALUES
  ('E-13', 'CH1 · Front door', 'Recording from the front door camera.', 'test-usb/cctv_ch1_front_door.mp4', '2026-03-12 22:41+02', 1),
  ('E-14', 'CH2 · Parking B2', 'Recording from the parking garage camera.', 'test-usb/cctv_ch2_parking.mp4', '2026-03-12 22:58+02', 2)
) AS f(code, title, descr, url, at, ord)
WHERE c.case_number = 'TEST-USB-01';


INSERT INTO image_regions (case_id, scene_id, evidence_id, region_type, x, y, w, h,
                           observed_details, revealed_text, clue_id, min_overlap)
VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 (SELECT scene_id FROM crime_scenes s JOIN cases c USING (case_id) WHERE c.case_number = 'TEST-USB-01'),
 NULL, 'area', 0.50898, 0.02026, 0.07459, 0.06077,
 'Security camera. Mounted high on the wall, facing the front door. A small red light is on: it is recording.',
 NULL,
 (SELECT clue_id FROM clues cl JOIN cases c USING (case_id) WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'CCTV-HOME-01'),
 0.30);

INSERT INTO image_regions (case_id, scene_id, evidence_id, region_type, x, y, w, h,
                           observed_details, revealed_text, clue_id, min_overlap)
VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 NULL,
 (SELECT evidence_id FROM evidence_items e JOIN cases c USING (case_id)
  WHERE c.case_number = 'TEST-USB-01' AND e.code = 'E-14'),
 'text', 0.70833, 0.77778, 0.10417, 0.05185,
 'Licence plate of the grey car.',
 'KH-7 41',
 (SELECT clue_id FROM clues cl JOIN cases c USING (case_id) WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'CL-PLATE-KH741'),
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

SELECT e.code, e.title, e.file_url FROM evidence_items e JOIN cases c USING (case_id)
WHERE c.case_number = 'TEST-USB-01' AND e.collected_location = 'CCTV-HOME-01' ORDER BY e.display_order;

SELECT cl.code AS clue, r.region_type,
       CASE WHEN r.scene_id IS NOT NULL THEN 'scene' ELSE 'video' END AS on_what,
       r.revealed_text
FROM image_regions r
JOIN cases c USING (case_id)
JOIN clues cl ON cl.clue_id = r.clue_id
WHERE c.case_number = 'TEST-USB-01' AND cl.code IN ('CCTV-HOME-01', 'CL-PLATE-KH741');
