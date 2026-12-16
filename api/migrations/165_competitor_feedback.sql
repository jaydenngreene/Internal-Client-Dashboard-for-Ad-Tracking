-- Competitor rebuild feedback (2026-12-15, Jayden). Under each rebuild the team
-- can now Test this, Test with changes (a note the creative agent applies) or
-- Dismiss (with an optional reason). The monthly competitor job reads these
-- notes back from GET /competitor-ideas/posted so later picks learn from them.
ALTER TABLE competitor_rebuilds
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS feedback TEXT,
  ADD COLUMN IF NOT EXISTS decided_by TEXT,
  ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
DO $$ BEGIN
  ALTER TABLE competitor_rebuilds ADD CONSTRAINT competitor_rebuilds_status_check CHECK (status IN ('open', 'testing', 'dismissed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Rebuilds already sent to testing before this column existed.
UPDATE competitor_rebuilds r SET status = 'testing'
 WHERE status = 'open' AND EXISTS (SELECT 1 FROM ad_variation_requests v WHERE v.client_id = r.client_id AND v.ad_id = 'cmp_' || r.id::text);
