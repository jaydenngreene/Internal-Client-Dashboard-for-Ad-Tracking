-- Customer reviews (2026-12-16, Jayden). Pulled nightly from each client's
-- Judge.me (lib/reviews/judgeme.ts) so the weekly creative plan can quote real
-- reviews as evidence. No customer contact info is stored: the reviewer is kept
-- as first name and last initial only, never email, phone or IP.
CREATE TABLE IF NOT EXISTS customer_reviews (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('judgeme')),
  external_id TEXT NOT NULL,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  title TEXT,
  body TEXT,
  product_title TEXT,
  product_handle TEXT,
  product_external_id TEXT,
  reviewer TEXT,
  verified_buyer BOOLEAN NOT NULL DEFAULT false,
  imported BOOLEAN NOT NULL DEFAULT false,
  -- curated = 'ok' and not archived in Judge.me: shown on the storefront.
  published BOOLEAN NOT NULL,
  has_pictures BOOLEAN NOT NULL DEFAULT false,
  reviewed_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, source, external_id)
);
CREATE INDEX IF NOT EXISTS customer_reviews_client_date ON customer_reviews (client_id, reviewed_at DESC);
