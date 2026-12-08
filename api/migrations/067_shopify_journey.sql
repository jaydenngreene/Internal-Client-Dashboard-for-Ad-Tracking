-- 2026-12-08: Shopify's own record of the visits before each order (first
-- and last visit, with UTMs), used to credit orders Kado's pixel missed.
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS shopify_journey JSONB;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS shopify_journey_checked_at TIMESTAMPTZ;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS journey_credited BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_purchases_journey_pending
  ON purchases (client_id, purchased_at) WHERE shopify_journey_checked_at IS NULL;

-- Last result of each Shopify sync per client (shown in Settings).
CREATE TABLE IF NOT EXISTS shopify_sync_status (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, kind)
);
