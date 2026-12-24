-- Your own test campaigns (2026-12-23, Jayden): campaigns built by hand in
-- Ads Manager, with the spend picked by hand, that Kado judges with the same
-- test rules as its own TEST_ campaigns (lib/creativeTesting/ownTests.ts).
-- Kado never changes them by itself: losers get a Turn off button, winners a
-- Graduate button that copies the same post into the SCALE campaign.
CREATE TABLE IF NOT EXISTS own_test_campaigns (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  meta_campaign_id TEXT NOT NULL,
  name TEXT,
  added_by TEXT,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, meta_campaign_id)
);

-- One row per ad Kado has judged in those campaigns.
CREATE TABLE IF NOT EXISTS own_test_ads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  meta_campaign_id TEXT NOT NULL,
  meta_ad_id TEXT NOT NULL,
  ad_name TEXT,
  adset_name TEXT,
  first_spend DATE,
  result TEXT CHECK (result IN ('watch', 'winner', 'killed', 'unread')),
  result_reason TEXT,
  watch_since DATE,
  result_at TIMESTAMPTZ,
  posted_at TIMESTAMPTZ,
  turned_off_at TIMESTAMPTZ,
  turned_off_by TEXT,
  graduated_at TIMESTAMPTZ,
  graduated_by TEXT,
  scale_ad_id TEXT,
  graduated_to TEXT,
  UNIQUE (client_id, meta_ad_id)
);
CREATE INDEX IF NOT EXISTS own_test_ads_client_idx ON own_test_ads (client_id, result);

-- The three campaigns Jayden picked on 2026-12-23.
INSERT INTO own_test_campaigns (client_id, meta_campaign_id, name, added_by)
SELECT DISTINCT ON (campaign_id) client_id, campaign_id, campaign_name, 'jayden (2026-12-23)'
FROM ad_costs
WHERE platform = 'facebook_ads'
  AND campaign_id IN ('120252064181020041', '120252031587700774', '120252195413130253')
ORDER BY campaign_id, date DESC
ON CONFLICT DO NOTHING;
