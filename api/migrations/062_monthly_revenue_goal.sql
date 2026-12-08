-- 2026-12-08: optional monthly revenue goal per client. 0 = no goal (every
-- goal-related number is hidden). Scaled to whatever range is being viewed.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS monthly_revenue_goal NUMERIC NOT NULL DEFAULT 0;

-- Pace alerts: one row per client/kind/period so an alert fires once, not daily.
CREATE TABLE IF NOT EXISTS pace_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  period_start DATE NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, kind, period_start)
);
