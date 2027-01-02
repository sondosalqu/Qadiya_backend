UPDATE persons p SET appearance = COALESCE(p.appearance, '{}'::jsonb) || v.extra::jsonb
FROM (VALUES
  ('P-01', '{"sex":"male"}'),
  ('P-02', '{"sex":"female","build":"slim"}'),
  ('P-03', '{"sex":"male"}'),
  ('P-04', '{"sex":"female"}')
) AS v(code, extra)
WHERE p.case_id = (SELECT case_id FROM cases WHERE case_number = 'QD-201') AND p.code = v.code;
