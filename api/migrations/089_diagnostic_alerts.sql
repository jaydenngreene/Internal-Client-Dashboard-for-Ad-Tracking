-- Diagnostic alerts + warm campaign monitor (2026-12-11).
-- Daily checks posted to each client's internal team channel: creative
-- fatigue, CPM jumps, Learning Limited ad sets, weak video hooks, and the
-- warm (retargeting) campaign monitor. See lib/diagnosticAlerts.ts.

-- Per-client switch, on by default.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS diagnostic_alerts BOOLEAN NOT NULL DEFAULT TRUE;

-- 3-second video plays (Meta's "video_view" action), for hook rate.
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS video_3s_views INTEGER;

-- Latest Meta delivery state per campaign / ad set, refreshed with every ad
-- cost sync: 7-day reach and frequency (frequency can't be summed from daily
-- rows), learning stage, and whether the ad set targets custom audiences.
CREATE TABLE IF NOT EXISTS meta_delivery_status (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('campaign', 'adset')),
  entity_id TEXT NOT NULL,
  name TEXT,
  campaign_id TEXT,
  campaign_name TEXT,
  effective_status TEXT,
  learning_status TEXT,
  -- First day Kado saw this ad set Learning Limited; cleared when it isn't.
  learning_limited_since DATE,
  uses_custom_audience BOOLEAN,
  reach_7d INTEGER,
  frequency_7d NUMERIC(8, 3),
  impressions_7d BIGINT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, level, entity_id)
);
CREATE INDEX IF NOT EXISTS meta_delivery_status_checked_idx ON meta_delivery_status (client_id, checked_at);
