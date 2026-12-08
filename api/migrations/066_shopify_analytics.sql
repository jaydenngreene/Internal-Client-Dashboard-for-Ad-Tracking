-- 2026-12-08: Shopify's own storefront numbers (sessions, conversion rate,
-- cart/checkout sessions) pulled daily via ShopifyQL with a per-store Admin API
-- token, so Kado can show Shopify's conversion rate next to its own.
CREATE TABLE IF NOT EXISTS shopify_daily_sessions (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  sessions INTEGER NOT NULL DEFAULT 0,
  visitors INTEGER,
  cart_sessions INTEGER,
  checkout_sessions INTEGER,
  completed_sessions INTEGER,
  conversion_rate NUMERIC,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, date)
);

-- When each incoming webhook last arrived and how Kado answered, so a missing
-- or misconfigured webhook (wrong address, wrong secret) is visible.
CREATE TABLE IF NOT EXISTS webhook_receipts (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  topic TEXT NOT NULL,
  last_status INTEGER NOT NULL,
  last_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  received_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (client_id, source, topic)
);
