-- "Make 1 / 2 / 3 new versions" of a winning ad, asked for in Slack
-- (2026-12-12, Jayden). Extra test budget the client agreed to: it never counts
-- against the planned weekly tests and never cancels one.
CREATE TABLE IF NOT EXISTS ad_variation_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  ad_id TEXT NOT NULL, -- the Meta ad the versions are made from; never changed by this
  ad_name TEXT NOT NULL,
  ad_count SMALLINT NOT NULL CHECK (ad_count BETWEEN 1 AND 3),
  daily_budget NUMERIC(10, 2) NOT NULL, -- what the button said
  target_cpa NUMERIC(10, 2) NOT NULL,
  -- The ad as it ran when asked: copy, landing page, and copies of its images.
  source JSONB NOT NULL,
  -- queued: waiting for the creative agent. made: versions saved as an ad set
  -- (posted_at: sent to Slack for approval). failed: the agent couldn't.
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'made', 'failed')),
  adset_id UUID REFERENCES creative_adsets(id) ON DELETE SET NULL,
  reject_note TEXT, -- why the team rejected the last round
  error TEXT,
  requested_by TEXT, -- Slack user id
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  posted_at TIMESTAMPTZ
);
-- One open request per ad, so two clicks can't both start one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_variation_requests_open ON ad_variation_requests(client_id, ad_id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_ad_variation_requests_ad ON ad_variation_requests(client_id, ad_id, requested_at);

-- The ad set holding a request's versions (TEST campaign, its own ad set).
ALTER TABLE creative_adsets ADD COLUMN IF NOT EXISTS variation_request_id UUID REFERENCES ad_variation_requests(id) ON DELETE SET NULL;
