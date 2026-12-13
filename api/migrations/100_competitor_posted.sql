-- Competitor creative, no repeats (2026-12-13, Jayden). Every competitor ad
-- (image idea or video link) Kado has posted for a client, by its Ad Library
-- id. The agent reads it before picking (GET .../competitor-ideas/posted) and
-- Kado refuses a post that repeats one, so the team never sees the same
-- competitor ad twice. Per client: another client may still use the same ad.
CREATE TABLE IF NOT EXISTS competitor_posted (
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  ad_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video')),
  brand TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, ad_id)
);
