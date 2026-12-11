-- Paired budget recommendations (2026-12-11): inside one ABO campaign, ad set A
-- (from_*) is slipping and ad set B (to_*) is climbing on less spend. Each
-- side is decided on its own in Slack or Kado: cut A, raise B, both, or keep.
ALTER TABLE budget_reallocation_suggestions DROP CONSTRAINT IF EXISTS budget_reallocation_suggestions_kind_check;
ALTER TABLE budget_reallocation_suggestions ADD CONSTRAINT budget_reallocation_suggestions_kind_check
  CHECK (kind IN ('shift', 'increase', 'decrease', 'pair'));
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS from_daily_budget NUMERIC(12, 2);
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS to_daily_budget NUMERIC(12, 2);
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS from_step_percent NUMERIC(5, 4);
-- What was done on each side: e.g. '-15%', '+20%', 'kept'; 'working' while Kado applies it.
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS from_decision TEXT;
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS to_decision TEXT;
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS from_decided_by TEXT;
ALTER TABLE budget_reallocation_suggestions ADD COLUMN IF NOT EXISTS to_decided_by TEXT;
