-- 2026-12-08: funnel accuracy fixes.

-- Partial refunds. Any refund used to mark the whole order refunded, dropping
-- it from revenue. Now revenue is the net amount; `refunded` means fully
-- refunded. gross_revenue keeps the original total once a refund lands.
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS gross_revenue NUMERIC;

-- Shopify retries webhooks; a refund must only count once.
CREATE TABLE IF NOT EXISTS processed_refunds (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  refund_id TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, refund_id)
);

-- Real checkout starts from Shopify's "Checkout creation" webhook. Shopify's
-- checkout pages are outside the site pixel, so tracked begin_checkout events
-- miss most of them.
CREATE TABLE IF NOT EXISTS shopify_checkouts (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  checkout_token TEXT NOT NULL,
  email TEXT,
  total NUMERIC,
  created_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, checkout_token)
);
CREATE INDEX IF NOT EXISTS idx_shopify_checkouts_client_created ON shopify_checkouts(client_id, created_at);

-- Each person's own drag-and-drop order of the client list.
CREATE TABLE IF NOT EXISTS user_client_order (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);
