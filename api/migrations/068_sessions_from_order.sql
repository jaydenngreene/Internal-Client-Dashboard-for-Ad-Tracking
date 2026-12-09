-- 2026-12-08: sessions Kado builds from an order's own data (Shopify landing
-- page, Shopify customer journey, Facebook & Instagram checkout channel) give
-- attribution credit but aren't real tracked visits, so visit/people counts
-- leave them out.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS from_order BOOLEAN NOT NULL DEFAULT false;
UPDATE sessions s SET from_order = true
FROM visitors v
WHERE v.id = s.visitor_id AND NOT s.from_order
  AND (v.anonymous_id LIKE 'shopify-journey:%' OR v.anonymous_id LIKE 'shopify-landing-site:%' OR v.anonymous_id LIKE 'shopify-channel:%');
