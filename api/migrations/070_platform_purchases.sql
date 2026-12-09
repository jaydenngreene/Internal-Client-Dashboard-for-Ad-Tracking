-- 2026-12-08: the ad platform's own reported purchases and purchase value per
-- ad per day (Meta's attribution: clicks and views, its own windows). Shown as
-- "Meta Says" next to Kado's numbers; never mixed into Kado's revenue.
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS platform_purchases INTEGER;
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS platform_purchase_value NUMERIC(14, 2);
