-- Budgets card (2026-12-21, Jayden): when a budget has no change on record,
-- the card says since when Kado has been watching it. budget_snapshots keeps
-- one row per object and moves seen_at on every 15-minute look, so the first
-- look is kept here. Rows that exist already get the time of this migration:
-- Kado has watched them at least that long.
ALTER TABLE budget_snapshots ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
