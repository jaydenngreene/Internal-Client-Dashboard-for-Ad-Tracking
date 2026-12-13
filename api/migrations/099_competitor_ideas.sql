-- Competitor creative (2026-12-13, Jayden). Every Monday the competitor agent
-- finds long-running image ads in each client's space (Meta Ad Library) and
-- rebuilds them for the client. Kado posts them to the team channel; each
-- rebuild has a "Test this" button that becomes an ad_variation_requests row
-- (source.kind = 'competitor'), built like new versions of a winner: its own
-- ad set in the TEST campaign, on top of the weekly plan.
CREATE TABLE IF NOT EXISTS competitor_rebuilds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  -- The competitor's ad: brand, Ad Library link, copied image, copy, why it wins.
  competitor JSONB NOT NULL,
  -- The version made for the client: copied image, copy, landing page, angle.
  rebuild JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_competitor_rebuilds_client ON competitor_rebuilds(client_id, created_at);
