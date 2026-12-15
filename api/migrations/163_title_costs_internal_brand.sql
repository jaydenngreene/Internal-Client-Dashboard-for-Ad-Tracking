-- Costs, round 2 (2026-12-15, fix/costs-2).
--
-- 1. order_line_items.cost_source gets two more values. Precedence for a
--    line's unit cost (lib/costs/lineCost.ts, the SQL in lib/costs/sync.ts):
--      shopify            the cost at sale: a Shopify cost read within 2 days
--                         of the order. Never overwritten once saved.
--      estimated_current  the variant's CURRENT Shopify cost, for lines sold
--                         before a cost was entered. Refreshed by the 3:50 AM
--                         ET shopify_costs job when the current cost changes.
--      manual_title       a cost typed in Settings for a product title with no
--                         Shopify product id (deleted or remade products).
--      fallback_pct       none of the above: the client's COGS % of the line.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
    WHERE con.conrelid = 'order_line_items'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%cost_source%'
  LOOP
    EXECUTE format('ALTER TABLE order_line_items DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE order_line_items ADD CONSTRAINT order_line_items_cost_source_check
  CHECK (cost_source IN ('shopify', 'estimated_current', 'manual_title', 'fallback_pct'));

-- 2. Manual cost per product title, for lines with no Shopify product id.
--    Matched case and whitespace insensitive. variant_key '' = every variant
--    of the title; a row for the exact variant wins over it.
CREATE OR REPLACE FUNCTION kado_title_key(t TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE AS $f$ SELECT lower(btrim(regexp_replace(COALESCE(t, ''), '[ \t\n\r\f\v]+', ' ', 'g'))) $f$;
CREATE OR REPLACE FUNCTION kado_variant_key(t TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE AS $f$ SELECT CASE WHEN kado_title_key(t) = 'default title' THEN '' ELSE kado_title_key(t) END $f$;

CREATE TABLE IF NOT EXISTS client_title_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  variant_title TEXT,
  title_key TEXT GENERATED ALWAYS AS (kado_title_key(title)) STORED,
  variant_key TEXT GENERATED ALWAYS AS (kado_variant_key(variant_title)) STORED,
  unit_cost NUMERIC(12, 4) NOT NULL CHECK (unit_cost >= 0),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, title_key, variant_key)
);

-- 3. The user's own brand (oko): no agency fee, and left out of every agency
--    fee, profit share and GCG revenue report or total. Seeded false for all.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS internal_brand BOOLEAN NOT NULL DEFAULT FALSE;
