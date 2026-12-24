-- SCALE bid strategy (2026-12-23, Jayden): lowest cost, or cost cap once a
-- client has the sales volume (lib/creativeTesting/scaleBidding.ts).
-- scale_cost_cap empty = target CPA + 15%. scale_cold_bid_strategy is what the
-- live SCALE_COLD campaign was made with (NULL = lowest cost, made before this).
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS scale_bid_strategy TEXT NOT NULL DEFAULT 'lowest_cost';
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS scale_cost_cap NUMERIC(10, 2);
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS scale_cold_bid_strategy TEXT;
DO $$ BEGIN
  ALTER TABLE creative_settings ADD CONSTRAINT creative_settings_scale_bid_strategy_check CHECK (scale_bid_strategy IN ('lowest_cost', 'cost_cap'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Nothing But Buckets starts on cost cap (39 Meta purchases the week of
-- 2026-12-16 to 22, 58 the week before). The others stay on lowest cost.
INSERT INTO creative_settings (client_id, scale_bid_strategy)
SELECT id, 'cost_cap' FROM clients WHERE name = 'Nothing But Buckets'
ON CONFLICT (client_id) DO UPDATE SET scale_bid_strategy = 'cost_cap', updated_at = NOW();
