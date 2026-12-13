-- The Meta ads / ad sets a brief to-do says to turn off (2026-12-12), so the
-- to-do can carry a Turn off button: [{"level": "ad"|"adset", "id", "name"}].
ALTER TABLE brief_todos ADD COLUMN IF NOT EXISTS off_targets JSONB;
