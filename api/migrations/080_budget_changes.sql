-- Every budget Kado changes (Slack buttons or the dashboard), and who did it
-- (2026-12-11). When a recommendation's budget no longer matches, Kado can say
-- "<name> changed it in Kado" instead of a generic "it changed".
CREATE TABLE IF NOT EXISTS budget_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  object_id TEXT NOT NULL,
  before_daily NUMERIC(12, 2),
  after_daily NUMERIC(12, 2),
  changed_by TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('slack', 'dashboard')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_budget_changes_object ON budget_changes (platform, object_id, created_at DESC);
