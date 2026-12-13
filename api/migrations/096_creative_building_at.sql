-- When Kado started building an ad set in Meta (2026-12-12). A build cut off by
-- a deploy is picked up again after 15 minutes instead of sitting in 'building'.
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS building_at TIMESTAMPTZ;
