-- AI team (2026-12-26, Jayden): Marcus (head of ops) and Ava (email and SMS
-- VA) work in Slack like teammates (lib/aiTeam). Drafts only: nothing here
-- sends to a client or a client's customers.

-- Every Slack message an agent has already picked up, so Slack's retries and
-- the app_mention + message pair for the same post are answered once.
CREATE TABLE IF NOT EXISTS ai_team_seen (
  agent TEXT NOT NULL,
  channel TEXT NOT NULL,
  ts TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent, channel, ts)
);

-- One row per agent reply: what it cost and which tools it used.
CREATE TABLE IF NOT EXISTS ai_team_turns (
  id BIGSERIAL PRIMARY KEY,
  agent TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT,
  trigger_ts TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  tool_calls JSONB NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ai_team_turns_created ON ai_team_turns (created_at);

-- Notes an agent keeps between jobs ("BlackB4U never discounts over 20%").
-- agent NULL = the whole team; client_id NULL = every client.
CREATE TABLE IF NOT EXISTS ai_team_notes (
  id BIGSERIAL PRIMARY KEY,
  agent TEXT,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  note TEXT NOT NULL,
  source TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ai_team_notes_active ON ai_team_notes (active, agent);

-- Work handed to an agent, by Jayden, a teammate or a schedule.
CREATE TABLE IF NOT EXISTS ai_team_tasks (
  id BIGSERIAL PRIMARY KEY,
  assignee TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'blocked', 'done', 'cancelled')),
  due_date DATE,
  channel TEXT,
  thread_ts TEXT,
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ai_team_tasks_open ON ai_team_tasks (assignee, status);
