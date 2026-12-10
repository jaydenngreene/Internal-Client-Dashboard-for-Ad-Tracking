-- To-do priority (2026-12-10). The agent ranks each day's to-dos; the brief
-- lists them in that order. A carried-over to-do shows a red dot if it was
-- high priority the day it was added, a yellow dot otherwise.
ALTER TABLE brief_todos ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'medium'
  CHECK (priority IN ('high', 'medium', 'low'));
ALTER TABLE brief_todos ADD COLUMN IF NOT EXISTS rank INT NOT NULL DEFAULT 0;
