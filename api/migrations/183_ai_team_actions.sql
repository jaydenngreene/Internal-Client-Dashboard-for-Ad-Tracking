-- AI team go-live cards (2026-12-26, Jayden). Ava asks to send, schedule or
-- set something live in Klaviyo with request_go_live (lib/aiTeam/goLive.ts).
-- Kado saves the exact action here and posts a card with Yes and No. Only
-- Jayden's Yes (AI_TEAM_BOSS) runs it, and Kado does the running, not Ava.
-- Pending cards expire after 24 hours.

CREATE TABLE IF NOT EXISTS ai_team_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent TEXT NOT NULL,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('campaign_send_now', 'campaign_schedule', 'flow_set_live', 'flow_message_set_live')),
  -- The Klaviyo campaign or flow id.
  target_id TEXT NOT NULL,
  -- The exact Klaviyo calls Kado will make, plus the summary the card shows.
  details JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'running', 'done', 'failed', 'rejected', 'expired')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  -- Slack user id of whoever pressed Yes or No.
  decided_by TEXT,
  result JSONB,
  error TEXT,
  channel TEXT,
  message_ts TEXT
);

-- One open card per Klaviyo campaign or flow, so two cards can't both run.
CREATE UNIQUE INDEX IF NOT EXISTS ai_team_actions_one_open
  ON ai_team_actions (client_id, target_id)
  WHERE status IN ('pending', 'approved', 'running');

CREATE INDEX IF NOT EXISTS ai_team_actions_status ON ai_team_actions (status, requested_at);
