-- Daily fatigue inputs per Meta ad (2026-12-14, fix/data-time). Kado kept no
-- daily frequency, so fatigue rules couldn't be backtested.
--
-- One row per ad per day. The day is the Meta ad account's own day: an ET day
-- for every Eastern account; for a non-ET account (account_timezone) it is
-- that zone's day (Meta can't re-slice unique reach by hour).
--
-- *_7d columns are Meta's own numbers for the trailing 7 days ending on
-- et_date (time_range since = et_date - 6, until = et_date), so frequency_7d
-- is real 7-day frequency (impressions / unique reach), not a sum of days.
-- Day columns (impressions, reach, link_clicks, spend) are that day alone, so
-- link CTR can be worked out for any window by summing clicks and impressions.
-- Reach is not additive across days: never sum reach.
CREATE TABLE IF NOT EXISTS ad_fatigue_daily (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'facebook_ads',
  ad_id TEXT NOT NULL,
  adset_id TEXT,
  campaign_id TEXT,
  campaign_name TEXT,
  et_date DATE NOT NULL,
  impressions INTEGER NOT NULL DEFAULT 0,
  reach INTEGER NOT NULL DEFAULT 0,
  link_clicks INTEGER NOT NULL DEFAULT 0,
  spend NUMERIC(12, 2) NOT NULL DEFAULT 0,
  link_ctr NUMERIC(9, 4),
  impressions_7d INTEGER,
  reach_7d INTEGER,
  frequency_7d NUMERIC(9, 4),
  link_clicks_7d INTEGER,
  link_ctr_7d NUMERIC(9, 4),
  account_timezone TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ad_fatigue_daily_key ON ad_fatigue_daily (client_id, ad_id, et_date);
CREATE INDEX IF NOT EXISTS ad_fatigue_daily_client_date ON ad_fatigue_daily (client_id, et_date);
