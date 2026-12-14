-- Klaviyo by ET day (2026-12-14, fix/data-time). The old sync stored each
-- campaign's trailing 30-day totals stamped on the sync date, so summing rows
-- over a date range counted the same sends many times. New rows are real
-- per-day numbers per campaign message (Klaviyo metric aggregates, by ET day):
-- basis = 'daily'. Old rows are kept as basis = 'window30' until one campaign
-- has been reconciled, then deleted by hand (docs/TECHNICAL_SPEC.md).
ALTER TABLE email_campaign_stats ADD COLUMN IF NOT EXISTS basis TEXT NOT NULL DEFAULT 'window30'
  CHECK (basis IN ('window30', 'daily'));
ALTER TABLE email_campaign_stats ADD COLUMN IF NOT EXISTS message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE email_campaign_stats DROP CONSTRAINT IF EXISTS email_campaign_stats_client_id_campaign_id_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS email_campaign_stats_key
  ON email_campaign_stats (client_id, campaign_id, message_id, date, basis);
