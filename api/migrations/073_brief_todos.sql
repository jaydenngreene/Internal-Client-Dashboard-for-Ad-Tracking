-- Morning brief to-dos (2026-12-09). The overnight agent suggests them; the
-- team ticks them Done or Dismiss in Slack. Open ones carry over into the next
-- day's brief until someone resolves them.
CREATE TABLE IF NOT EXISTS brief_todos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  who TEXT NOT NULL,
  text TEXT NOT NULL,
  first_brief_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  resolved_by TEXT, -- Slack user id of whoever ticked it
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_brief_todos_client_status ON brief_todos(client_id, status, created_at);
