-- Client ad pages (2026-12-14, Jayden). The Facebook page names each client's
-- ads run under. The competitor agent reads them from GET /clients (ad_pages)
-- and never picks an ad from any GCG client's page. Replaces the list that was
-- typed into the job file, the scheduled prompt and the checklist.
-- Page ids come from creative_settings.page_id where set.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS ad_page_names TEXT[] NOT NULL DEFAULT '{}';

UPDATE clients SET ad_page_names = ARRAY['BlackB4U', 'shopblackb4u'] WHERE name = 'BlackB4U' AND ad_page_names = '{}';
UPDATE clients SET ad_page_names = ARRAY['DW Appeal'] WHERE name = 'DW Appeal' AND ad_page_names = '{}';
UPDATE clients SET ad_page_names = ARRAY['IKO Sportswear'] WHERE name = 'IKO Sportswear' AND ad_page_names = '{}';
UPDATE clients SET ad_page_names = ARRAY['Nothing But Buckets', 'TNT Worldwide', 'TNTWORLDWIDE'] WHERE name = 'Nothing But Buckets' AND ad_page_names = '{}';
UPDATE clients SET ad_page_names = ARRAY['OKO'] WHERE lower(name) = 'oko' AND ad_page_names = '{}';
