-- ICA follow-up questions go to the client the day after the form comes in,
-- at 10 AM ET (2026-12-11, Jayden), not straight away.
ALTER TABLE ica_runs ADD COLUMN IF NOT EXISTS questions_send_at TIMESTAMPTZ;
ALTER TABLE ica_runs DROP CONSTRAINT IF EXISTS ica_runs_status_check;
ALTER TABLE ica_runs ADD CONSTRAINT ica_runs_status_check
  CHECK (status IN ('awaiting_form', 'intake', 'questions_scheduled', 'awaiting_answers', 'generating', 'done', 'failed'));
