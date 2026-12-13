-- Competitor creative, no repeats part 2 (2026-12-13, Jayden). The agent also
-- records competitor ads it rebuilt (or picked as video links) but didn't post:
-- dropped by the head agent, a failed image, NEEDS_HUMAN, a broken run. They
-- count as used, so a later run never makes them again.
ALTER TABLE competitor_posted ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted';
ALTER TABLE competitor_posted ADD COLUMN IF NOT EXISTS reason TEXT;
DO $$ BEGIN
  ALTER TABLE competitor_posted ADD CONSTRAINT competitor_posted_status CHECK (status IN ('posted', 'dropped'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
