-- Upload ads tab (2026-12-21, Jayden): remove metadata (camera, phone, GPS,
-- dates, software, author) from every image and video uploaded for an ad.
-- On for every client unless someone turns it off on the tab.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS strip_ad_metadata BOOLEAN NOT NULL DEFAULT TRUE;
