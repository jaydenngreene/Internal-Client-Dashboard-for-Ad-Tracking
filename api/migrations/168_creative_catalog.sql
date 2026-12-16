-- Creative tab (2026-12-15): catalog ads (Meta creatives with a product set)
-- get their own top 3, apart from videos and statics. NULL = not known yet.
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS creative_is_catalog BOOLEAN;
