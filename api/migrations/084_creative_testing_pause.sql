-- Creative testing on/off (2026-12-11, Jayden): turning it off pauses the TEST
-- campaigns (never SCALE) and remembers when, so turning it back on resumes
-- the tests with their clocks moved forward by the days it was off.
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
