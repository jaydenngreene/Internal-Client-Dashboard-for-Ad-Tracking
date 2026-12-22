-- Weekly video creative report (2026-12-22). One row per client per posted
-- report: which videos were in the top 5 lists (so the next report can mark
-- what's new) and what the agent wrote.
CREATE TABLE IF NOT EXISTS video_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  report_date DATE NOT NULL,
  last90_ids TEXT[] NOT NULL DEFAULT '{}',
  all_time_ids TEXT[] NOT NULL DEFAULT '{}',
  body JSONB NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, report_date)
);
