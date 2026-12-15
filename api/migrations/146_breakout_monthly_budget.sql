-- SOP features (2026-12-14, Agent 4).
--
-- breakout_copies: an ad set whose last 3 days ran 30%+ under target CPA on
-- 5+ purchases gets a card to duplicate it at 1.5x or 2x the budget (same
-- campaign, built paused, budget set, then turned on). Once the copy has held
-- target for 3 days, a second card offers to turn the original down or off.
CREATE TABLE IF NOT EXISTS breakout_copies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'facebook_ads',
  source_adset_id TEXT NOT NULL,
  source_name TEXT,
  campaign_id TEXT,
  source_daily NUMERIC(12, 2),
  multiplier NUMERIC(4, 2),
  copy_adset_id TEXT,
  copy_daily NUMERIC(12, 2),
  status TEXT NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered', 'building', 'live', 'failed', 'dismissed', 'original_offered', 'done')),
  verdict JSONB,
  decided_by TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  live_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_breakout_copies_client ON breakout_copies (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_breakout_copies_source ON breakout_copies (platform, source_adset_id, created_at DESC);

-- Every change to the monthly ad budget (clients.monthly_budget_target), from
-- Settings or from a "Raise the monthly budget and do it" click. A trigger
-- writes the row, so no path can skip it; Kado sets kado.actor / kado.via /
-- kado.reason for the transaction to say who and why.
CREATE TABLE IF NOT EXISTS monthly_budget_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  before_amount NUMERIC(12, 2),
  after_amount NUMERIC(12, 2),
  changed_by TEXT,
  via TEXT,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_monthly_budget_changes_client ON monthly_budget_changes (client_id, created_at DESC);

CREATE OR REPLACE FUNCTION log_monthly_budget_change() RETURNS trigger AS $$
BEGIN
  IF NEW.monthly_budget_target IS DISTINCT FROM OLD.monthly_budget_target THEN
    INSERT INTO monthly_budget_changes (client_id, before_amount, after_amount, changed_by, via, reason)
    VALUES (
      NEW.id, OLD.monthly_budget_target, NEW.monthly_budget_target,
      NULLIF(current_setting('kado.actor', true), ''),
      COALESCE(NULLIF(current_setting('kado.via', true), ''), 'settings'),
      NULLIF(current_setting('kado.reason', true), '')
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_monthly_budget_change ON clients;
CREATE TRIGGER trg_monthly_budget_change
  AFTER UPDATE OF monthly_budget_target ON clients
  FOR EACH ROW EXECUTE FUNCTION log_monthly_budget_change();
