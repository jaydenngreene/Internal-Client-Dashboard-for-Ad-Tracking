-- Real costs per product (2026-12-14, fix/costs). Kado used to keep only the
-- first line item's title (purchases.product). These tables hold every line
-- of every Shopify order, each variant's "Cost per item", and the actual
-- Shopify Payments fee per order, so COGS, fees and break-even come from real
-- orders instead of a flat percent.

-- One row per Shopify order line. Filled by the orders webhook and by the
-- backfill (npm run backfill --workspace api -- costs). unit_cost_at_sale is
-- the variant's Shopify cost when the line was saved (or when the daily cost
-- sync first saw a cost for it). cost_source 'fallback_pct' = no Shopify cost:
-- COGS for that line is the client's COGS % of the line's net price, worked
-- out when it is read, so a changed COGS % applies at once.
CREATE TABLE IF NOT EXISTS order_line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id UUID NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  shopify_line_id TEXT NOT NULL,
  product_id TEXT,
  variant_id TEXT,
  sku TEXT,
  title TEXT,
  variant_title TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  unit_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
  -- Every discount on the line (line and order level), for the whole line.
  line_discount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  gift_card BOOLEAN NOT NULL DEFAULT FALSE,
  unit_cost_at_sale NUMERIC(12, 4),
  cost_source TEXT NOT NULL DEFAULT 'fallback_pct' CHECK (cost_source IN ('shopify', 'fallback_pct')),
  purchased_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, shopify_line_id)
);
CREATE INDEX IF NOT EXISTS idx_order_lines_purchase ON order_line_items (purchase_id);
CREATE INDEX IF NOT EXISTS idx_order_lines_client_time ON order_line_items (client_id, purchased_at);
CREATE INDEX IF NOT EXISTS idx_order_lines_variant ON order_line_items (client_id, variant_id) WHERE variant_id IS NOT NULL;

-- Each variant's Shopify "Cost per item" (inventoryItem.unitCost), synced
-- daily by shopify_costs (3:50 AM ET). Needs the read_products and
-- read_inventory scopes; without them the sync skips and says so.
CREATE TABLE IF NOT EXISTS variant_costs (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL,
  product_id TEXT,
  product_title TEXT,
  variant_title TEXT,
  sku TEXT,
  unit_cost NUMERIC(12, 4),
  currency TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, variant_id)
);

-- Payment fee per order. 'shopify_payments' = the actual fee Shopify charged
-- (order transactions, read_orders). 'fallback_pct' = no actual fee yet (not
-- captured, or another gateway): the client's payment fee % of the total
-- charged is used when read, and the daily sync looks again for 14 days.
CREATE TABLE IF NOT EXISTS order_payment_fees (
  purchase_id UUID PRIMARY KEY REFERENCES purchases(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  fee_amount NUMERIC(12, 2),
  fee_source TEXT NOT NULL CHECK (fee_source IN ('shopify_payments', 'fallback_pct')),
  gateways TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_fees_client ON order_payment_fees (client_id, fee_source);

-- What the Kado Shopify app may read per store, from the last cost sync.
-- /health, the setup checklist and the brief name the missing scopes.
CREATE TABLE IF NOT EXISTS shopify_cost_sync_state (
  client_id UUID PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  scopes TEXT[],
  missing_scopes TEXT[],
  variants_synced INTEGER,
  variants_with_cost INTEGER,
  fees_checked INTEGER,
  last_cost_sync_at TIMESTAMPTZ,
  last_fee_sync_at TIMESTAMPTZ,
  error TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
