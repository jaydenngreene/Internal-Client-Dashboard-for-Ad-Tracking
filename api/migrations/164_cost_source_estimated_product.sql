-- Product-level cost estimate (2026-12-15, fix/costs-product-fallback).
-- A line whose variant was deleted (variant_id NULL, or no current cost for
-- it) while its product still exists in Shopify takes the median of that
-- product's current variant costs: cost_source 'estimated_product'. People
-- read it as "estimated from current cost", like estimated_current.
-- Precedence (lib/costs/lineCost.ts): shopify > estimated_current >
-- estimated_product > manual_title > fallback_pct.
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
  CHECK (cost_source IN ('shopify', 'estimated_current', 'estimated_product', 'manual_title', 'fallback_pct'));
