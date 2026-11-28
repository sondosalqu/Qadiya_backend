-- =====================================================================
--  QADIYA – الدفتر الجلد على الطاولة صار "كتاب" (مذكرات L. H.)
--  بتنضاف على القضية التجريبية TEST-USB-01.
--
--  نفس فكرة الورقة بالضبط، بس الكود بيبلش بـ BOOK- فبيفتح كتاب بصفحتين.
--  الصفحات: E-05 .. E-10 (display_order = رقم الصفحة)
--  السطر المهم: صفحة 3 "in a grey car. Plate ends in 41." (بيربط مع نمرة السيارة بالفيديو)
--
--  للحذف:
--    UPDATE image_regions SET clue_id = NULL WHERE clue_id = (SELECT clue_id FROM clues WHERE code = 'BOOK-DIARY-01');
--    DELETE FROM image_regions WHERE clue_id = (SELECT clue_id FROM clues WHERE code = 'CL-GREY-CAR');
--    DELETE FROM evidence_items WHERE collected_location = 'BOOK-DIARY-01';
--    DELETE FROM clues WHERE code IN ('BOOK-DIARY-01', 'CL-GREY-CAR');
-- =====================================================================

BEGIN;

-- 1) الـclues
INSERT INTO clues (case_id, code, title, description) VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'BOOK-DIARY-01', 'Leather diary', 'Personal diary of L. H.'),
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 'CL-GREY-CAR', 'Grey car, plate ends in 41', 'Diary entry 05/03: K. was seen with a man in a grey car, plate ending in 41.')
ON CONFLICT (case_id, code) DO NOTHING;

-- 2) صفحات الكتاب (6 صفحات، ظاهرة من الأول)
INSERT INTO evidence_items (case_id, origin_type, code, media_type, title, description, source,
                            file_url, collected_location, is_hidden_initially, display_order)
SELECT c.case_id, 'police', p.code, 'document', p.title, 'Page of a handwritten diary.', 'Leather diary',
       p.file_url, 'BOOK-DIARY-01', FALSE, p.ord
FROM cases c
CROSS JOIN (VALUES
  ('E-05', 'Diary - page 1', 'test-usb/diary_page_1.png', 1),
  ('E-06', 'Diary - page 2', 'test-usb/diary_page_2.png', 2),
  ('E-07', 'Diary - page 3', 'test-usb/diary_page_3.png', 3),
  ('E-08', 'Diary - page 4', 'test-usb/diary_page_4.png', 4),
  ('E-09', 'Diary - page 5', 'test-usb/diary_page_5.png', 5),
  ('E-10', 'Diary - page 6', 'test-usb/diary_page_6.png', 6)
) AS p(code, title, file_url, ord)
WHERE c.case_number = 'TEST-USB-01';

-- 3) الدفتر اللي بالمسرح صار يفتح الكتاب (نفس المنطقة القديمة، بس ربطناها بالـclue وغيرنا الوصف)
UPDATE image_regions
SET clue_id = (SELECT clue_id FROM clues cl JOIN cases c USING (case_id)
               WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'BOOK-DIARY-01'),
    observed_details = 'Leather Diary. Worn leather cover; the elastic band has been pulled off. Many pages are filled with handwriting.'
WHERE case_id = (SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01')
  AND scene_id IS NOT NULL
  AND observed_details LIKE 'Leather Notebook%';

-- 4) السطر المهم بصفحة 3
INSERT INTO image_regions (case_id, scene_id, evidence_id, region_type, x, y, w, h,
                           observed_details, revealed_text, clue_id, min_overlap)
VALUES
((SELECT case_id FROM cases WHERE case_number = 'TEST-USB-01'),
 NULL,
 (SELECT evidence_id FROM evidence_items e JOIN cases c USING (case_id)
  WHERE c.case_number = 'TEST-USB-01' AND e.collected_location = 'BOOK-DIARY-01' AND e.display_order = 3),
 'text', 0.09222, 0.24815, 0.73635, 0.05509,
 'A handwritten line near the top of the page.',
 'in a grey car. Plate ends in 41.',
 (SELECT clue_id FROM clues cl JOIN cases c USING (case_id) WHERE c.case_number = 'TEST-USB-01' AND cl.code = 'CL-GREY-CAR'),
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

SELECT r.region_type, cl.code AS clue, left(r.observed_details, 30) AS details,
       CASE WHEN r.scene_id IS NOT NULL THEN 'scene' ELSE 'page' END AS on_what
FROM image_regions r
JOIN cases c USING (case_id)
LEFT JOIN clues cl ON cl.clue_id = r.clue_id
WHERE c.case_number = 'TEST-USB-01' AND cl.code IN ('BOOK-DIARY-01', 'CL-GREY-CAR');

SELECT code, title, display_order FROM evidence_items
WHERE collected_location = 'BOOK-DIARY-01' ORDER BY display_order;
