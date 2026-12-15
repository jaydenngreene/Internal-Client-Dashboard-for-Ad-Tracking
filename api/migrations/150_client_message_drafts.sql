-- Client message approval gate (2026-12-14, Agent 2). Nothing reaches a
-- client without a click: every client-facing Slack message (weekly summary,
-- monthly recap, goal hit, record day/week, winning ad, ICA questions) is
-- saved here first and posted in the client's internal gcg- channel with
-- Approve & send / Edit / Skip. One reminder at 24 hours, expired at 48.
CREATE TABLE IF NOT EXISTS client_message_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  -- Same kind + key = the same message (a retry never makes a second draft).
  dedupe_key TEXT NOT NULL,
  text TEXT NOT NULL,
  original_text TEXT NOT NULL,
  -- Charts ({images: [{url, alt}]}) and kind-specific data (ICA run id).
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- pending: waiting for a click. sending: claimed by one Approve click.
  -- manual: posted as "copy and share yourself" (no buttons possible).
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'expired', 'manual')),
  -- The approval card in the gcg- channel (for chat.update).
  team_channel TEXT,
  team_ts TEXT,
  edits JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{by, at, text}]
  decided_by TEXT, -- Slack user id
  decided_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  reminded_at TIMESTAMPTZ,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, kind, dedupe_key)
);
CREATE INDEX IF NOT EXISTS client_message_drafts_pending ON client_message_drafts (created_at) WHERE status = 'pending';
