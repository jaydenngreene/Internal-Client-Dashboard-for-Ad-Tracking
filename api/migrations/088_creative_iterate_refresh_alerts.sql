-- Creative testing (2026-12-11, Jayden): winner iterations, SCALE refresh
-- reminders and batch failure alerts.

-- Winner iteration: an ad that puts new hooks (on-image headline and primary
-- text) on a winner's same image. Holds the winner's concept_id. A winner
-- counts as iterated once a batch (not rejected) has an ad pointing at it.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS iterates_concept_id TEXT;
CREATE INDEX IF NOT EXISTS idx_creative_concepts_iterates ON creative_concepts(client_id, lower(iterates_concept_id))
  WHERE iterates_concept_id IS NOT NULL;

-- SCALE refresh reminder: days a graduated ad runs in SCALE before Kado
-- reminds the team to refresh it (new hooks on it, or a new winner).
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS scale_refresh_days SMALLINT NOT NULL DEFAULT 21
  CHECK (scale_refresh_days BETWEEN 14 AND 28);

-- One row per Slack alert Kado has posted, so each one goes out once:
-- a batch that failed to build, an ad Meta rejected, a weekly batch that never
-- arrived, a SCALE ad due for a refresh.
CREATE TABLE IF NOT EXISTS creative_alerts (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, alert_key)
);
