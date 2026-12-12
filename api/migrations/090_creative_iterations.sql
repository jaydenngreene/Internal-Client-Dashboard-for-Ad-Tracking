-- Creative testing iterations (2026-12-11, Jayden).
-- New hooks on a proven ad's same image run in the TEST campaign in their own
-- ad set (one per week per audience), apart from the unique angle slots.
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS is_iteration BOOLEAN NOT NULL DEFAULT FALSE;

-- A SCALE ad qualifies for iteration only if its 14-day ROAS is at least
-- max(iterate_min_roas, target_roas). Purchase-based clients only.
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS iterate_min_roas NUMERIC(5, 2) NOT NULL DEFAULT 3.5
  CHECK (iterate_min_roas BETWEEN 0.5 AND 50);
