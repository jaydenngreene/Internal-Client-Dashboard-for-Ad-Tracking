-- Per-client setup checklist + connection health (2026-12-11).
-- Manual items (onboarding call, ICA, access grants) are ticked by a person;
-- automatic ones are checked by Kado and stored in client_health_state.
CREATE TABLE IF NOT EXISTS client_setup_items (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done', 'not_needed')),
  done_by TEXT,
  done_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, item_key)
);

-- Last result of each automatic check, so the daily health job only posts to
-- Slack when something breaks or gets fixed (not every day it stays broken).
CREATE TABLE IF NOT EXISTS client_health_state (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  check_key TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  applies BOOLEAN NOT NULL DEFAULT TRUE,
  detail TEXT,
  since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, check_key)
);
