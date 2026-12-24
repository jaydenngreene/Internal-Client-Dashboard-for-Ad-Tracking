-- Pre-launch creative score (2026-12-23, Jayden): each concept is scored from
-- the client's own finished tests before it launches (creativeTesting/scoring.ts).
-- Saved on the concept so it stays what it was at launch, and can be compared
-- with the real result later. Advice only: nothing is blocked on it.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS score SMALLINT CHECK (score BETWEEN 0 AND 100);
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS score_confidence TEXT CHECK (score_confidence IN ('low', 'medium', 'high'));
-- [{kind, text, wins?, tests?}], the top lines first. kind 'recent_kill' = the same angle was killed in the last 90 days.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS score_reasons JSONB;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS scored_at TIMESTAMPTZ;
