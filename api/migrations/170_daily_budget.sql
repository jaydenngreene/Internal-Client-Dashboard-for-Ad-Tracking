-- Daily ad budget (2026-12-16, Jayden). Settings takes $X/day; Kado works out
-- the month's budget from it and saves it to monthly_budget_target, which every
-- headroom, pacing and funding check already reads (lib/dailyBudget.ts):
--   this month: spent through yesterday (ET) + X x days left including today
--   each new month: X x days in the month (daily_budget_roll job)
-- daily_budget_month is the YYYY-MM the monthly figure was last worked out for.
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS daily_budget_target NUMERIC(12, 2) CHECK (daily_budget_target IS NULL OR daily_budget_target >= 0),
  ADD COLUMN IF NOT EXISTS daily_budget_month TEXT;
