-- 2026-12-08: an order was occasionally credited twice (two attribution runs
-- at the same moment), doubling its credited revenue. One row per order per
-- visit from now on; existing credit is rescaled to the order's revenue.
DELETE FROM attributions a USING attributions b
WHERE a.purchase_id = b.purchase_id AND a.session_id = b.session_id AND a.id > b.id;
CREATE UNIQUE INDEX IF NOT EXISTS attributions_purchase_session_uniq ON attributions (purchase_id, session_id);

UPDATE attributions a
SET attributed_revenue = p.revenue * a.credit_fraction / t.f
FROM purchases p, (SELECT purchase_id, SUM(credit_fraction) AS f FROM attributions GROUP BY purchase_id) t
WHERE a.purchase_id = p.id AND t.purchase_id = a.purchase_id AND NOT p.refunded AND t.f > 0;

-- Customers whose lifetime value took the doubled order twice.
UPDATE customer_ltv l
SET revenue_lifetime = r.rev, purchase_count = r.n, last_updated = NOW()
FROM (
  SELECT p.client_id, p.email, SUM(p.revenue) AS rev, COUNT(*)::int AS n FROM purchases p
  WHERE EXISTS (SELECT 1 FROM attributions a WHERE a.purchase_id = p.id) AND NOT p.refunded
  GROUP BY 1, 2
) r
WHERE r.client_id = l.client_id AND r.email = l.email
  AND l.revenue_lifetime > r.rev + 0.5 AND l.purchase_count > r.n;
