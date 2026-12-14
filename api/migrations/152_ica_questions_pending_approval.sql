-- ICA follow-up questions now wait for a team click before they reach the
-- client (2026-12-14, Agent 2): questions_scheduled -> (due) ->
-- questions_pending_approval -> (Approve & send) -> awaiting_answers.
ALTER TABLE ica_runs DROP CONSTRAINT IF EXISTS ica_runs_status_check;
ALTER TABLE ica_runs ADD CONSTRAINT ica_runs_status_check
  CHECK (status IN ('awaiting_form', 'intake', 'questions_scheduled', 'questions_pending_approval', 'awaiting_answers', 'generating', 'done', 'failed'));
