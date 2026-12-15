-- SOP features (2026-12-14, Agent 4).
--
-- budget_snapshots: the last daily budget Kado saw on every live Meta
-- campaign and ad set. A 15-minute job compares Meta with this table, and a
-- budget that moved without a Kado change behind it was changed in Ads
-- Manager: it is logged in budget_changes with via = 'ads_manager', so the
-- 72-hour cooldown counts it too.
CREATE TABLE IF NOT EXISTS budget_snapshots (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  object_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('campaign', 'adset')),
  name TEXT,
  campaign_id TEXT,
  daily_budget NUMERIC(12, 2),
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (platform, object_id)
);
CREATE INDEX IF NOT EXISTS idx_budget_snapshots_client ON budget_snapshots (client_id);

-- Ads Manager changes are logged next to Kado's own.
-- Drop whatever the old CHECK on via is called (normally budget_changes_via_check).
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'budget_changes'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%via%'
  LOOP
    EXECUTE format('ALTER TABLE budget_changes DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE budget_changes ADD CONSTRAINT budget_changes_via_check CHECK (via IN ('slack', 'dashboard', 'ads_manager'));
ALTER TABLE budget_changes ADD COLUMN IF NOT EXISTS object_name TEXT;
CREATE INDEX IF NOT EXISTS idx_budget_changes_client ON budget_changes (client_id, created_at DESC);

-- Follow-ups Kado owes after someone acts: a cut is judged again 3 days later
-- (cut), a hold is looked at again 7 days later (hold), and a breakout copy is
-- checked once it has run 3 days (breakout). due_on is an ET date.
CREATE TABLE IF NOT EXISTS rec_followups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cut', 'hold', 'breakout')),
  platform TEXT NOT NULL DEFAULT 'facebook_ads',
  level TEXT NOT NULL DEFAULT 'adset' CHECK (level IN ('ad', 'adset', 'campaign')),
  object_id TEXT NOT NULL,
  object_name TEXT,
  -- What started it: the budget change, the breakout copy row, or nothing.
  budget_change_id UUID REFERENCES budget_changes(id) ON DELETE SET NULL,
  breakout_id UUID,
  before_daily NUMERIC(12, 2),
  after_daily NUMERIC(12, 2),
  due_on DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'posted', 'acted', 'dismissed', 'done', 'failed')),
  -- cut: over | held | recovered | kept | paused | rolled_back | dismissed;
  -- hold: new | still_holding | no_longer_holding; breakout: copy_held | copy_missed | closed
  outcome TEXT,
  verdict JSONB,
  error TEXT,
  acted_by TEXT,
  -- When its Slack card went out (one SOP card per ad set per ET day).
  posted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_rec_followups_due ON rec_followups (status, due_on);
-- One open follow-up of a kind per object.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rec_followups_open ON rec_followups (kind, platform, object_id) WHERE status = 'pending';
