-- Performance spike flags (2026-12-23, Jayden): CPA up, ROAS down or CPM up
-- far outside the client's own normal range (lib/spikeFlags.ts). One row per
-- client, ET day judged and flag, written by the daily 7:45 AM ET spike_flags
-- job. The Overview "Performance flags" card reads it; Slack dedupe stays in
-- pace_alerts.
CREATE TABLE IF NOT EXISTS performance_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  as_of DATE NOT NULL, -- the last ET day in the window (yesterday when the job ran)
  metric TEXT NOT NULL, -- sales | cpa | roas | cpm
  kind TEXT NOT NULL, -- spike | pattern
  window_label TEXT NOT NULL,
  current_value NUMERIC NOT NULL,
  baseline_value NUMERIC NOT NULL,
  change_pct NUMERIC NOT NULL,
  driver TEXT,
  tracking_suspect BOOLEAN NOT NULL DEFAULT false,
  headline TEXT NOT NULL,
  line TEXT NOT NULL, -- plain text: what moved, vs normal, likely cause, what to check
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, as_of, metric, kind)
);

CREATE INDEX IF NOT EXISTS performance_flags_client_day ON performance_flags (client_id, as_of DESC);
