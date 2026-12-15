-- Decision attribution (2026-12-14, fix/data-time). The one attribution that
-- ad decisions (pause, scale, winners) read: the last PAID click within 7 days
-- before the purchase. Paid = a click id (fbclid, gclid, msclkid, ttclid) or a
-- paid utm_medium. Direct and organic visits never take credit. One row per
-- purchase that has a paid click; purchases without one have no row.
-- Dashboard attribution models (attributions table) are unchanged.
CREATE TABLE IF NOT EXISTS decision_attributions (
  purchase_id UUID PRIMARY KEY REFERENCES purchases(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  -- How the click was tied to an ad: ad id, ad name inside its campaign,
  -- ad set, campaign, or not at all (a paid click Kado can't place).
  match_level TEXT NOT NULL CHECK (match_level IN ('ad_id', 'ad_name', 'adset', 'campaign', 'unmatched_paid')),
  campaign_id TEXT,
  adset_id TEXT,
  ad_id TEXT,
  click_at TIMESTAMPTZ NOT NULL,
  purchased_at TIMESTAMPTZ NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_decision_attr_client_time ON decision_attributions (client_id, purchased_at);
CREATE INDEX IF NOT EXISTS idx_decision_attr_ad ON decision_attributions (client_id, ad_id) WHERE ad_id IS NOT NULL;
