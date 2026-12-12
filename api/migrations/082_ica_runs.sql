-- ICA Intelligence System runs (2026-12-11): web form -> clarification
-- questions in the client's Slack channel -> Parts 1-4 written by Claude,
-- checked by the Head Boss reviewer -> PDF + Markdown in the gcg- channel.
CREATE TABLE IF NOT EXISTS ica_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'awaiting_form'
    CHECK (status IN ('awaiting_form', 'intake', 'awaiting_answers', 'generating', 'done', 'failed')),
  respondent TEXT,
  answers JSONB,
  intake JSONB,              -- { understood: string[], questions: string[] }
  clarifications JSONB,      -- [{ question, answer }]
  answered_by TEXT,
  messages JSONB,            -- Claude conversation so far (resume point)
  parts JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviews JSONB NOT NULL DEFAULT '[]'::jsonb,
  final_md TEXT,
  pdf BYTEA,
  attempts INT NOT NULL DEFAULT 0,
  error TEXT,
  created_by UUID,
  submitted_at TIMESTAMPTZ,
  answered_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ica_runs_client ON ica_runs (client_id, created_at DESC);
