-- Ad rejection and account health monitor (2026-12-23). Every morning at
-- 6:10 AM ET Kado reads each client's Meta ad account for rejected ads
-- (DISAPPROVED or WITH_ISSUES) and the account's own status
-- (lib/creativeTesting/rejectionMonitor.ts). Read only: Kado never edits,
-- turns off or re-submits an ad.

-- One row per flagged ad. resolved_at is set once the ad is no longer
-- flagged (fixed, approved, turned off or deleted).
CREATE TABLE IF NOT EXISTS meta_rejected_ads (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  meta_ad_id TEXT NOT NULL,
  ad_name TEXT,
  campaign_name TEXT,
  adset_name TEXT,
  status TEXT NOT NULL,
  reasons TEXT,
  ad_created_at TIMESTAMPTZ,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (client_id, meta_ad_id)
);

CREATE INDEX IF NOT EXISTS meta_rejected_ads_open ON meta_rejected_ads (client_id) WHERE resolved_at IS NULL;

-- One row per client per ET day: the 30-day rejection rate and the account status.
CREATE TABLE IF NOT EXISTS meta_account_health (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  ads_made_30d INT,
  rejected_30d INT,
  rate NUMERIC(6, 4),
  account_status INT,
  disable_reason INT,
  error TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, date)
);
