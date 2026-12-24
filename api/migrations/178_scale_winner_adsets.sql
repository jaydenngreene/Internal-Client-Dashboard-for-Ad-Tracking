-- One ad set per winner in SCALE (2026-12-23, Jayden): each graduated winner
-- gets its own WIN_ ad set with a minimum daily spend for its first 7 days
-- (lib/creativeTesting/results.ts createWinnerAdset). The daily SCALE check
-- (scaleCheck.ts) takes the minimum off on day 7 and offers Turn off buttons.
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS min_spend NUMERIC(10, 2);
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS min_spend_until DATE;
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS min_spend_removed_at TIMESTAMPTZ;
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS turned_off_at TIMESTAMPTZ;
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS turned_off_by TEXT;
