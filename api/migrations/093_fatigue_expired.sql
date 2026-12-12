-- Creative fatigue flags can now close on their own (2026-12-12): when the ad
-- is paused, archived or deleted in Meta the flag is 'expired', same as
-- pause_candidates and budget_reallocation_suggestions.
ALTER TABLE creative_fatigue_signals DROP CONSTRAINT IF EXISTS creative_fatigue_signals_status_check;
ALTER TABLE creative_fatigue_signals ADD CONSTRAINT creative_fatigue_signals_status_check
  CHECK (status IN ('active', 'dismissed', 'expired'));
