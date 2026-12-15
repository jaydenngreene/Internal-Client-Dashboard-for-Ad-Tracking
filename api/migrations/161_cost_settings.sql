-- Real costs per product, settings (2026-12-14, fix/costs).
--
-- Fulfillment: fulfillment_cost_flat ($ per order) already exists. This adds
-- an optional $ per item. Either or both: per order cost = flat + per item x
-- units. Shipping the customer pays never offsets it.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS fulfillment_cost_per_item NUMERIC(10, 2);

-- Agency fee. INTERNAL PROFIT ONLY: never in break-even, any ad decision or
-- rule, and never shown to a client (guard test: costs/__tests__).
--   none | rev_share (% of gross or net sales, per order) |
--   retainer ($ per month, prorated by ET days) | both
ALTER TABLE clients ADD COLUMN IF NOT EXISTS agency_fee_type TEXT NOT NULL DEFAULT 'none'
  CHECK (agency_fee_type IN ('none', 'rev_share', 'retainer', 'both'));
ALTER TABLE clients ADD COLUMN IF NOT EXISTS agency_rev_share_pct NUMERIC(6, 3);
ALTER TABLE clients ADD COLUMN IF NOT EXISTS agency_rev_share_base TEXT NOT NULL DEFAULT 'net'
  CHECK (agency_rev_share_base IN ('gross', 'net'));
ALTER TABLE clients ADD COLUMN IF NOT EXISTS agency_retainer_monthly NUMERIC(12, 2);
