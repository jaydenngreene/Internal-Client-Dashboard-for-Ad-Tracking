-- Net sales per purchase (2026-12-14, fix/data-time). revenue stays as it was
-- (Shopify total_price); these sit next to it. Reports switch to net_sales
-- only when METRICS_REVENUE_BASIS=net_sales (lib/metrics/storeRevenue.ts).
-- NULL net_sales = not backfilled yet. Non-Shopify purchases store their
-- processor amount as net_sales with revenue_basis 'processor_amount'.
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS net_sales NUMERIC(12, 2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS gross_sales NUMERIC(12, 2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS discounts NUMERIC(12, 2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS tax NUMERIC(12, 2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS shipping NUMERIC(12, 2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS taxes_included BOOLEAN;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS revenue_basis TEXT NOT NULL DEFAULT 'total_price'
  CHECK (revenue_basis IN ('total_price', 'net_sales', 'processor_amount'));
