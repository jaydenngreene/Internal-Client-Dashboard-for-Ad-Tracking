-- Learning Limited cards in the morning brief (2026-12-14, Jayden): Combine
-- with another ad set, Raise budget, Widen audience, or Dismiss. One row per
-- click that changes something (or dismisses); an ad set with one in the last
-- 7 days gets no card, so Meta has a week to react before Kado asks again.
CREATE TABLE IF NOT EXISTS learning_limited_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  adset_id TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'done', 'failed')),
  detail TEXT,
  slack_user TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS learning_limited_actions_adset_idx ON learning_limited_actions (client_id, adset_id, created_at DESC);
