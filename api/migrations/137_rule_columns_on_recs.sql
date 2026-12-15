-- One rulebook, step 4 (2026-12-14). Cards are built from rule_verdicts, and
-- every card shows which rule fired and the numbers behind it. Budget cards
-- gain a 'rollback' kind (undo a raise that went bad).
ALTER TABLE pause_candidates
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS rule_numbers JSONB,
  ADD COLUMN IF NOT EXISTS decision_source TEXT;

ALTER TABLE budget_reallocation_suggestions
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS rule_numbers JSONB,
  ADD COLUMN IF NOT EXISTS decision_source TEXT;

ALTER TABLE creative_fatigue_signals
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS rule_numbers JSONB,
  ADD COLUMN IF NOT EXISTS decision_source TEXT;

ALTER TABLE brief_todos
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS rule_numbers JSONB,
  ADD COLUMN IF NOT EXISTS decision_source TEXT;

ALTER TABLE budget_reallocation_suggestions DROP CONSTRAINT IF EXISTS budget_reallocation_suggestions_kind_check;
ALTER TABLE budget_reallocation_suggestions ADD CONSTRAINT budget_reallocation_suggestions_kind_check
  CHECK (kind IN ('shift', 'increase', 'decrease', 'pair', 'rollback'));
