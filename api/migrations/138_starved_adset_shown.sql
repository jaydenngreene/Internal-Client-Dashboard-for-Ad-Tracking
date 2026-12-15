-- Starved ads, grouped per ad set (2026-12-14). Each starved ad set shows in
-- the brief at most once a week, unless its starved count changes. One row
-- per client and ad set: the count it was shown with and the ET day.
CREATE TABLE IF NOT EXISTS starved_adset_shown (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  adset_id TEXT NOT NULL,
  starved_count INTEGER NOT NULL,
  shown_on DATE NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, adset_id)
);
