-- Raw competitor scans (2026-12-14, Jayden). Every Apify Ad Library pull the
-- competitor agent makes, saved as Apify returned it, so a pick (days running,
-- copies, the ad itself) can be checked again after the run. Kept 13 months:
-- older scans for a client are deleted when a new one is saved.
CREATE TABLE IF NOT EXISTS competitor_scans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('keyword', 'page')),
  query TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  items JSONB NOT NULL,
  scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS competitor_scans_client_run ON competitor_scans (client_id, run_id);
CREATE INDEX IF NOT EXISTS competitor_scans_client_time ON competitor_scans (client_id, scanned_at);
