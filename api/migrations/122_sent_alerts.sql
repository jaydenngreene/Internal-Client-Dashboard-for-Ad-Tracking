-- Alert dedupe (2026-12-14). One row per client and alert key, holding when
-- it was last sent. lib/alertDedupe.ts claims a key atomically: the insert or
-- update only succeeds if the key was never sent or was last sent longer ago
-- than the quiet period, so two runs can't both send the same alert.
CREATE TABLE IF NOT EXISTS sent_alerts (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, alert_key)
);
