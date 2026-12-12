-- Video ads launched from Slack (2026-12-11, Jayden). /kado-ad (or "@Kado new
-- ad") in a client's #gcg- channel opens a form; Kado uploads the video to
-- Meta and makes the ad. One row per launch, for history and to find what
-- Kado made in Meta when something fails half way. Separate from creative
-- testing (creative_adsets / creative_concepts), which stays static only.
CREATE TABLE IF NOT EXISTS slack_video_ads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  slack_user_id TEXT NOT NULL,
  kado_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  slack_channel_id TEXT NOT NULL,
  ad_name TEXT NOT NULL,
  placement TEXT NOT NULL CHECK (placement IN ('existing_adset', 'new_adset')),
  landing_url TEXT,
  url_tags TEXT,
  requested_status TEXT NOT NULL CHECK (requested_status IN ('ACTIVE', 'PAUSED')),
  daily_budget NUMERIC(10, 2), -- new ad set only; NULL when the campaign holds the budget (CBO)
  -- What Kado made (or used) in Meta, filled in as it goes.
  meta_campaign_id TEXT,
  meta_adset_id TEXT,
  meta_video_id TEXT,
  meta_creative_id TEXT,
  meta_ad_id TEXT,
  status TEXT NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'live', 'failed')),
  error TEXT,
  request JSONB NOT NULL DEFAULT '{}', -- the form as submitted (no tokens)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS slack_video_ads_client_idx ON slack_video_ads (client_id, created_at DESC);
