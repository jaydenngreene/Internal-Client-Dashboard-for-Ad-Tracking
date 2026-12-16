-- Redo preview (2026-12-15, Jayden): replaces Test with changes. The team types
-- what to change; the creative agent remakes the preview and Kado posts the new
-- one with the same buttons, so the team sees it before anything is tested.
ALTER TABLE competitor_rebuilds DROP CONSTRAINT IF EXISTS competitor_rebuilds_status_check;
ALTER TABLE competitor_rebuilds ADD CONSTRAINT competitor_rebuilds_status_check CHECK (status IN ('open', 'redo', 'testing', 'dismissed'));
ALTER TABLE competitor_rebuilds
  -- How many times the preview was remade.
  ADD COLUMN IF NOT EXISTS round INT NOT NULL DEFAULT 0,
  -- Earlier versions, oldest first: [{rebuild, note, asked_by, asked_at}].
  ADD COLUMN IF NOT EXISTS history JSONB NOT NULL DEFAULT '[]',
  -- The agent run remaking it, so two runs never do the same one.
  ADD COLUMN IF NOT EXISTS claim_run TEXT,
  ADD COLUMN IF NOT EXISTS claim_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_competitor_rebuilds_redo ON competitor_rebuilds(status) WHERE status = 'redo';
