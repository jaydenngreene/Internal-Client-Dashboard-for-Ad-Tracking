-- Meta attribution window and learning status (2026-12-14, fix/data-time).
--
-- Every Meta insights pull now asks for 7-day click + 1-day view explicitly.
-- platform_attribution records which window a row's platform_purchases used
-- ('7d_click,1d_view'); NULL = pulled before this change (account default).
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS platform_attribution TEXT;

-- One row per Meta ad account: its own time zone and currency, so a non-ET
-- account (its days are not ET days) is visible.
CREATE TABLE IF NOT EXISTS meta_account_info (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  name TEXT,
  timezone_name TEXT,
  timezone_offset_hours NUMERIC(5, 2),
  currency TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, account_id)
);

-- Learning status inputs per ad set (lib/metrics/learning.ts). Covers every
-- ad set that is active or had spend in the last 30 days.
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS last_sig_edit_at TIMESTAMPTZ;
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS created_time TIMESTAMPTZ;
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS daily_budget NUMERIC(12, 2);
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS budget_level TEXT;
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS attribution_spec JSONB;
-- When Kado saw daily_budget change between two syncs (an Ads Manager edit).
ALTER TABLE meta_delivery_status ADD COLUMN IF NOT EXISTS budget_changed_at TIMESTAMPTZ;
