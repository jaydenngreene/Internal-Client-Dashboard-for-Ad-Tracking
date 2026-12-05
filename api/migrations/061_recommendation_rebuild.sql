-- Recommendation engine rebuild (2026-12-04): blended revenue, per-client
-- profit targets, ad-set-level budget recommendations, outcome tracking.
-- See api/src/lib/recommendations/.

-- 1. Per-client targets. Both optional; when neither is set the target falls
--    back to break-even ROAS computed from cogs/fee/fulfillment margins.
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS target_roas NUMERIC(8, 3),
  ADD COLUMN IF NOT EXISTS target_cpa NUMERIC(10, 2);

-- 2. Pause candidates: 14/7-day blended evidence instead of a single day.
ALTER TABLE pause_candidates
  ADD COLUMN IF NOT EXISTS campaign_id TEXT,
  ADD COLUMN IF NOT EXISTS adset_id TEXT,
  ADD COLUMN IF NOT EXISTS adset_name TEXT,
  ADD COLUMN IF NOT EXISTS window_days INTEGER,
  ADD COLUMN IF NOT EXISTS spend NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS blended_revenue NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS traced_revenue NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS blended_sales NUMERIC(10, 2),
  ADD COLUMN IF NOT EXISTS roas NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS recent_roas NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS target_roas NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS target_source TEXT,
  ADD COLUMN IF NOT EXISTS confidence TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

-- 'expired' = no longer meets the rule on a later run (auto-closed so the
-- pending list only ever shows what's true today).
ALTER TABLE pause_candidates DROP CONSTRAINT IF EXISTS pause_candidates_status_check;
ALTER TABLE pause_candidates ADD CONSTRAINT pause_candidates_status_check
  CHECK (status IN ('pending', 'confirmed', 'dismissed', 'failed', 'expired'));

-- 3. Budget recommendations: single-entity increase/decrease in addition to
--    shifts, at campaign (CBO) or ad set (ABO) level — whichever actually owns
--    the budget. from_/to_campaign_id hold the budget-owning object's id
--    (a campaign id or an ad set id, per `level`); one side is null for
--    increase/decrease.
ALTER TABLE budget_reallocation_suggestions
  ALTER COLUMN from_campaign_id DROP NOT NULL,
  ALTER COLUMN to_campaign_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'shift',
  ADD COLUMN IF NOT EXISTS level TEXT NOT NULL DEFAULT 'campaign',
  ADD COLUMN IF NOT EXISTS from_parent_name TEXT,
  ADD COLUMN IF NOT EXISTS to_parent_name TEXT,
  ADD COLUMN IF NOT EXISTS from_spend NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS to_spend NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS current_daily_budget NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS suggested_daily_budget NUMERIC(12, 2),
  -- Fraction of the live daily budget to add/remove on confirm (re-read live
  -- at confirm time, so a budget changed since detection isn't clobbered).
  ADD COLUMN IF NOT EXISTS step_percent NUMERIC(5, 4),
  ADD COLUMN IF NOT EXISTS target_roas NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS target_source TEXT,
  ADD COLUMN IF NOT EXISTS confidence TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE budget_reallocation_suggestions DROP CONSTRAINT IF EXISTS budget_reallocation_suggestions_kind_check;
ALTER TABLE budget_reallocation_suggestions ADD CONSTRAINT budget_reallocation_suggestions_kind_check
  CHECK (kind IN ('shift', 'increase', 'decrease'));
ALTER TABLE budget_reallocation_suggestions DROP CONSTRAINT IF EXISTS budget_reallocation_suggestions_level_check;
ALTER TABLE budget_reallocation_suggestions ADD CONSTRAINT budget_reallocation_suggestions_level_check
  CHECK (level IN ('campaign', 'adset'));
ALTER TABLE budget_reallocation_suggestions DROP CONSTRAINT IF EXISTS budget_reallocation_suggestions_status_check;
ALTER TABLE budget_reallocation_suggestions ADD CONSTRAINT budget_reallocation_suggestions_status_check
  CHECK (status IN ('pending', 'confirmed', 'dismissed', 'failed', 'expired'));

-- Old unique index can't dedupe rows with a null side; replace it with one
-- that treats null as ''.
DROP INDEX IF EXISTS idx_budget_realloc_pending_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_rec_pending_unique
  ON budget_reallocation_suggestions (client_id, platform, kind, (COALESCE(from_campaign_id, '')), (COALESCE(to_campaign_id, '')))
  WHERE status = 'pending';

-- 4. Outcome tracking: every confirmed recommendation gets measured 7 days
--    before vs 7 days after (blended profit in the affected scope), so the
--    rules can be judged on results instead of assumptions.
CREATE TABLE IF NOT EXISTS recommendation_outcomes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  rec_type TEXT NOT NULL CHECK (rec_type IN ('pause', 'budget')),
  rec_id UUID NOT NULL,
  action TEXT NOT NULL, -- 'pause' | 'increase' | 'decrease' | 'shift'
  platform TEXT NOT NULL,
  scope_level TEXT NOT NULL CHECK (scope_level IN ('campaign', 'adset')),
  scope_ids TEXT[] NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pre_spend NUMERIC(12, 2),
  pre_revenue NUMERIC(12, 2),
  pre_profit NUMERIC(12, 2),
  post_spend NUMERIC(12, 2),
  post_revenue NUMERIC(12, 2),
  post_profit NUMERIC(12, 2),
  account_roas_pre NUMERIC(10, 4),
  account_roas_post NUMERIC(10, 4),
  verdict TEXT CHECK (verdict IN ('helped', 'hurt', 'neutral')),
  evaluated_at TIMESTAMPTZ,
  error TEXT,
  UNIQUE (rec_type, rec_id)
);

CREATE INDEX IF NOT EXISTS idx_rec_outcomes_client ON recommendation_outcomes(client_id, evaluated_at);
