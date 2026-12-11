-- Creative testing image pipeline (2026-12-11).

-- What Kado saw in each product-page photo, so each one is only looked at once.
-- Only photos with product_only AND view = 'front' can go in an ad: never a
-- photo with a person in it, and the front before the back.
CREATE TABLE IF NOT EXISTS product_image_checks (
  image_url TEXT PRIMARY KEY,
  product_handle TEXT,
  position SMALLINT,
  view TEXT NOT NULL CHECK (view IN ('front', 'back', 'side', 'detail', 'other')),
  has_person BOOLEAN NOT NULL,
  product_only BOOLEAN NOT NULL,
  plain_background BOOLEAN NOT NULL,
  note TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The product photo each finished ad image was built from (proof the real
-- product was used, never a generated one).
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS product_image_urls TEXT[];
